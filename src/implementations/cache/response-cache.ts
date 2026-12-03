/**
 * response-cache.ts —— 文本类网络响应的磁盘缓存
 *
 * 解决的问题：一次调研里模型常反复抓同一页（换措辞、失败重试、多轮追问），
 * 每次都是真请求——既慢又白烧 Tavily 额度。缓存以「命名空间 + 请求要素」哈希为键，
 * 把响应体存成一条条 JSON 文件（沿用 trace 的"每事一文件、可人工查看"取向）。
 * 边界：只缓存 GET/2xx/文本类响应；二进制交给 file-download 落盘，那本身就是缓存。
 * 失败一律静默降级为"未命中"——缓存是加速器，绝不能成为故障源。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { diag } from '../../utils/logger.js';

export const cacheConfigSchema = z.object({
  enabled: z.boolean().describe('是否缓存 web-fetch / web-search 的结果'),
  ttlHours: z.number().min(0.01).describe('有效期（小时）；新闻类建议 1，文档站可 24'),
  maxEntries: z.number().int().positive().describe('最多保留条目数，超出按最旧淘汰'),
  maxMb: z.number().positive().describe('缓存目录体积上限（MB）'),
  dir: z.string().min(1).describe('缓存目录（相对项目根）'),
});

export interface CacheConfig {
  readonly enabled: boolean;
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly dir: string;
}

interface CacheRecord {
  readonly key: string;
  readonly label: string;      // 人类可读的键来源（URL 或查询词），仅供排查
  readonly storedAt: number;   // Unix 毫秒
  readonly expiresAt: number;
  readonly body: string;
}

interface FileRow {
  readonly name: string;
  readonly mtime: number;
  readonly size: number;
}

/** 可缓存的内容类型：文本类；二进制（image/audio/video/zip/octet-stream）不缓存。 */
export function isCacheableContentType(contentType: string): boolean {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mime === '') {return false;}
  if (mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/')) {return false;}
  if (mime === 'application/octet-stream') {return false;}
  return mime.startsWith('text/') || mime.includes('json') || mime.includes('xml')
    || mime.includes('html') || mime.includes('javascript') || mime.includes('csv');
}

export class ResponseCache {
  private readonly config: CacheConfig;
  /** 最近一轮后台清理：不阻塞抓取，但可被 settle() 等待（测试要确定性，不赌时序）。 */
  private gc: Promise<void> = Promise.resolve();

  constructor(config: CacheConfig) {
    this.config = config;
  }

  /** 装配层入口：配置未开启即返回 undefined，消费方据此跳过整条缓存路径。 */
  static fromConfig(config: CacheConfig): ResponseCache | undefined {
    return config.enabled ? new ResponseCache(config) : undefined;
  }

  /** 键 = 命名空间与要素的稳定序列化哈希；换查询词即换键，不会串数据。 */
  static key(namespace: string, parts: readonly string[]): string {
    return createHash('sha256').update([namespace, ...parts].join('\u0000')).digest('hex').slice(0, 32);
  }

  private pathFor(key: string): string {
    return join(resolve(this.config.dir), `${key}.json`);
  }

  async get(key: string): Promise<string | undefined> {
    try {
      const raw = await readFile(this.pathFor(key), 'utf8');
      const record = JSON.parse(raw) as CacheRecord;
      if (typeof record.body !== 'string' || Date.now() >= record.expiresAt) {return undefined;}
      return record.body;
    } catch {
      return undefined; // 不存在 / 坏文件 / 解析失败：一律视为未命中
    }
  }

  async set(key: string, label: string, body: string): Promise<void> {
    try {
      const dir = resolve(this.config.dir);
      await mkdir(dir, { recursive: true });
      const now = Date.now();
      const record: CacheRecord = { key, label, storedAt: now, expiresAt: now + this.config.ttlMs, body };
      await writeFile(this.pathFor(key), `${JSON.stringify(record)}\n`, 'utf8');
      // 清理放在写后异步跑：抓取热路径不等它；上限因此是"最终一致"而非瞬时精确。
      this.gc = this.collectGarbage();
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      diag('cache', `写入失败（忽略）：${reason}`);
    }
  }

  /** 等后台清理收尾（测试断言目录状态前调用）。 */
  async settle(): Promise<void> {
    await this.gc;
    this.gc = this.collectGarbage();
    await this.gc;
  }

  /** 当前条目数（测试与诊断用）。 */
  async size(): Promise<number> {
    try {return (await readdir(resolve(this.config.dir))).filter((n) => n.endsWith('.json')).length;}
    catch {return 0;}
  }

  /**
   * 淘汰：条目数或总体积超上限就按最旧删。目录规模受 maxEntries 约束（默认 500），
   * 全量 stat 只有几毫秒，故每次写入后都查，两个上限都能及时生效——
   * 包括"单条就超体积"这种极端情况：它会被自己那轮清理删掉（上限是硬约束）。
   * 排序用 (mtime, 名) 双键，避免同一毫秒写入时淘汰方向不确定。
   */
  private async collectGarbage(): Promise<void> {
    try {
      const dir = resolve(this.config.dir);
      let files: string[];
      try {
        files = (await readdir(dir)).filter((name) => name.endsWith('.json'));
      } catch {return;}
      if (files.length === 0) {return;}
      if (files.length <= this.config.maxEntries && !await this.overBytes(dir, files)) {return;}

      const statRows = await Promise.all(files.map(async (name): Promise<FileRow | undefined> => {
        try {
          const info = await stat(join(dir, name));
          return { name, mtime: info.mtimeMs, size: info.size };
        } catch {return undefined;}
      }));
      const rows = statRows
        .filter((row): row is FileRow => row !== undefined)
        .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));

      let count = rows.length;
      let bytes = rows.reduce((sum, row) => sum + row.size, 0);
      for (const row of rows) {
        if (count <= this.config.maxEntries && bytes <= this.config.maxBytes) {break;}
        await rm(join(dir, row.name), { force: true }).catch(() => {});
        count -= 1;
        bytes -= row.size;
      }
    } catch {/* 清理失败无所谓 */}
  }

  /** 体积是否超限：先粗筛（条目少时直接按 stat 求和），超过即返回 true。 */
  private async overBytes(dir: string, files: readonly string[]): Promise<boolean> {
    let bytes = 0;
    for (const name of files) {
      try {
        bytes += (await stat(join(dir, name))).size;
        if (bytes > this.config.maxBytes) {return true;}
      } catch {/* 读不到就跳过 */}
    }
    return false;
  }
}
