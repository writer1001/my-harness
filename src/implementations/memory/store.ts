/**
 * store.ts —— 长期记忆的存储层（纯 IO，不含任何模型调用）
 *
 * 框架每次运行都从零开始；本模块保存跨会话可复用的经验，包括站点特性、已验证的做法、用户偏好，
 * 的偏好，下一场会话一无所知。压缩只解决一次会话内的窗口长度，跨会话什么都不留。
 *
 * 形态选的是**每条一个 markdown 文件 + 装配时现扫索引**，而不是一个巨型文件加向量库：
 * - 单文件并发写会互相覆盖，且越长越难定位；一条一文件天然可分可删可 diff，用户能自己改。
 * - 索引现扫不落盘，就不会出现"索引与条目脱节"这种要用户手工修复的状态。
 * - 不做语义检索（embedding）：条目量级是几十条，把标题与"何时看"全列进系统提示比相似度
 *   排序更可控，也少一个模型依赖与一份向量存储。条目真长到索引塞不下时再谈分层。
 *
 * 每条记忆的形状刻意只有三项元信息（标题、何时看、正文）。"何时看"是这份设计的关键：
 * 光有标题不足以让模型判断该不该展开读，而一个自由标签字段很快会退化成无人维护的装饰。
 */
import { mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface MemoryEntry {
  readonly name: string;
  readonly file: string;
  readonly title: string;
  readonly when: string;
  readonly bytes: number;
}

export type WriteMode = 'new' | 'append' | 'update';

export interface WriteRequest {
  readonly name: string;
  readonly title: string;
  readonly when: string;
  readonly body: string;
  readonly mode: WriteMode;
}

/** 目录扫描上限：再多说明用法不对（记忆该合并而非无限增殖），列不全也比扫爆好。 */
const MAX_ENTRIES = 300;
/** 单条只读前这么多字节来解析元信息：正文可能很长，索引不需要读完。 */
const HEAD_BYTES = 4096;

export interface MemoryStoreOptions {
  readonly root: string;
  /** 相对项目根的记忆目录（装配层由 config memory.dir 注入）。 */
  readonly dir: string;
}

export class MemoryStore {
  readonly dir: string;
  private readonly root: string;

  constructor(options: MemoryStoreOptions) {
    this.root = resolve(options.root);
    this.dir = options.dir;
  }

  /** 记忆目录的绝对路径。 */
  get absoluteDir(): string {return join(this.root, this.dir);}

  /** name → 文件名（含扩展名）。slug 化后同名即同文件，这是 update/append 的定位方式。 */
  fileFor(name: string): string {return `${slugify(name)}.md`;}

  /**
   * 列出全部条目。目录不存在返回空表（首次使用是常态，不该报错）。
   * 排序按文件名而非修改时间：同一份记忆在任何进程都得出同一份索引，装配过程不留随机性。
   */
  async list(): Promise<MemoryEntry[]> {
    let names: string[];
    try {
      names = (await readdir(this.absoluteDir)).filter((n) => n.endsWith('.md')).sort();
    } catch {return [];}

    const entries: MemoryEntry[] = [];
    for (const file of names.slice(0, MAX_ENTRIES)) {
      const path = join(this.absoluteDir, file);
      const info = await stat(path).catch(() => undefined);
      if (info === undefined || !info.isFile()) {continue;}
      // 只读头部：解析标题与"何时看"用不到正文，一条长记忆不该为建索引被整份读进内存。
      const head = await readHead(path, HEAD_BYTES);
      if (head === undefined) {continue;}
      const parsed = parseEntry(head, file);
      entries.push({
        name: file.replace(/\.md$/, ''),
        file: `${this.dir}/${file}`,
        title: parsed.title,
        when: parsed.when,
        bytes: info.size,
      });
    }
    return entries;
  }

  /**
   * 生成注入系统提示的索引段。
   *
   * 空目录返回空串——装配层据此完全不追加这一段，省得给模型一句"你没有任何记忆"的噪声。
   * 超出字符预算时按已列条数截断并明说还剩几条：让模型知道索引不完整，否则它会以为
   * 记过的东西就这些，转而去重复记。
   */
  async indexText(maxChars: number): Promise<{ text: string; count: number; omitted: number }> {
    const entries = await this.list();
    if (entries.length === 0) {return { text: '', count: 0, omitted: 0 };}

    const header = `## 长期记忆（框架注入，目录 ${this.dir}/，跨会话有效）`;
    const howTo = `读全文：file-read "${this.dir}/<文件>"；补充或修正：memory-write。`;
    const lines: string[] = [];
    let used = header.length + howTo.length + 2;
    let omitted = 0;

    for (const entry of entries) {
      const title = sanitizeIndexField(entry.title, 120);
      const when = sanitizeIndexField(entry.when, 160);
      const row = `- ${title}｜何时看：${when || '（未标注）'}｜${entry.file}`;
      if (used + row.length + 1 > maxChars) {omitted += 1; continue;}
      used += row.length + 1;
      lines.push(row);
    }

    const tail = omitted > 0 ? `\n（索引已达长度上限，另有 ${omitted} 条未列出：需要时用 search-file 在 ${this.dir}/ 里找）` : '';
    return { text: `${header}\n\n${howTo}\n\n${lines.join('\n')}${tail}`, count: lines.length, omitted };
  }

  /** 写入一条记忆。返回相对路径与当前条目数供工具排版。 */
  async write(request: WriteRequest): Promise<{ ok: true; file: string; created: boolean; entries: number } | { ok: false; error: string }> {
    const file = this.fileFor(request.name);
    const target = join(this.absoluteDir, file);
    const existing = await readFile(target, 'utf8').catch(() => undefined);

    if (request.mode === 'new' && existing !== undefined) {
      return {
        ok: false,
        error: `记忆 "${request.name}" 已存在（${this.dir}/${file}）。要补充用 mode=append，要整篇替换用 mode=update，或换个 name`,
      };
    }
    if (request.mode !== 'new' && existing === undefined) {
      return { ok: false, error: `记忆 "${request.name}" 不存在（${this.dir}/${file}）。新建用 mode=new` };
    }

    const title = request.title.trim() || request.name.trim();
    const when = request.when.trim();
    const body = request.body.trim();
    if (body === '') {return { ok: false, error: 'Invalid arguments: body 不能为空——没有正文的记忆条目毫无用处' };}

    let content: string;
    if (request.mode === 'append' && existing !== undefined) {
      const base = existing.replace(/\s+$/, '');
      content = `${base}\n\n${body}\n`;
    } else if (request.mode === 'update' && existing !== undefined) {
      // 整篇替换但保留原有 when：调用者没重申时不该把它抹掉（那会让索引里的判据突然消失）。
      const parsed = parseEntry(existing, file);
      content = render(title, when || parsed.when, body);
    } else {
      content = render(title, when, body);
    }

    try {
      await mkdir(this.absoluteDir, { recursive: true });
      await writeFile(target, content, 'utf8');
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `记忆写入失败：${reason}` };
    }

    // 计数只要目录项数，不必把每条都解析一遍（list() 是为索引服务的，这里用不上它的字段）。
    const count = (await readdir(this.absoluteDir).catch(() => [])).filter((n) => n.endsWith('.md')).length;
    return { ok: true, file: `${this.dir}/${file}`, created: existing === undefined, entries: count };
  }
}

function render(title: string, when: string, body: string): string {
  return `# ${title}\nwhen: ${when}\n\n${body}\n`;
}

/**
 * 索引字段净化：标题与"何时看"来自模型或用户手改的文件，属于不可信数据。
 * 索引行用 `｜` 分列、用换行分行，因此这两类字符必须剥掉，否则一条记忆可以伪造出
 * 额外的索引行、把文字伪装成框架注入；控制符同样会破坏阅读与前缀缓存。
 */
function sanitizeIndexField(value: string, maxChars: number): string {
  return value
    .replace(/[\r\n\t\u0000-\u001f\u007f｜|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

/**
 * 从条目前部解析标题与"何时看"。
 *
 * 容错是必需的：文件可能被用户手改过、可能被旧版本写出、可能首行不是标题。解析不出来时
 * 回退到文件名，宁可索引糙一点也不能让一条畸形文件把整个索引打断。
 */
function parseEntry(head: string, file: string): { title: string; when: string } {
  const fallback = file.replace(/\.md$/, '');
  let title = '';
  let when = '';
  for (const line of head.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (title === '' && trimmed.startsWith('# ')) {title = trimmed.slice(2).trim(); continue;}
    if (when === '' && /^when\s*[:：]/i.test(trimmed)) {
      when = trimmed.replace(/^when\s*[:：]/i, '').trim();
    }
    if (title !== '' && when !== '') {break;}
  }
  return { title: title || fallback, when };
}

/**
 * name → 文件名主体。
 * 用**白名单**而不是黑名单替换：name 由模型给，空格、标点、斜杠、点号、反斜杠、特殊符号全部
 * 被替换为连字符 - 只保留 Unicode 字母与数字（中文在内），点号无法存活。
 */
export function slugify(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned === '' ? 'note' : cleaned;
}

/** 读文件前 maxBytes 字节并解码；文件消失或读失败返回 undefined（索引容忍缺条）。 */
async function readHead(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const handle = await open(path, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {await handle.close();}
  } catch {return undefined;}
}
