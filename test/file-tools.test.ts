import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileWriteTool } from '../src/implementations/tools/fs/file-write-tool.js';
import { FileReadTool } from '../src/implementations/tools/fs/file-read-tool.js';
import { ListDirTool } from '../src/implementations/tools/fs/list-dir-tool.js';
import { SearchFileTool } from '../src/implementations/tools/fs/search-file-tool.js';
import { SearchContentTool } from '../src/implementations/tools/fs/search-content-tool.js';

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-tools-'));
  created.push(dir);
  return dir;
}

describe('file-write / file-read', () => {
  it('写到根内并读回', async () => {
    const root = await tempRoot();
    const writer = new FileWriteTool({ root });
    const reader = new FileReadTool({ root });

    const written = await writer.execute({ filename: 'a.txt', content: 'hello' }, { sessionId: 's' });
    expect(written.ok).toBe(true);

    const read = await reader.execute({ filename: 'a.txt' }, { sessionId: 's' });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.data).toBe('hello');
    }
  });

  it('拒绝越界写入', async () => {
    const root = await tempRoot();
    const writer = new FileWriteTool({ root });
    const result = await writer.execute({ filename: '../escape.txt', content: 'x' }, { sessionId: 's' });
    expect(result.ok).toBe(false);
  });
});

describe('list-dir', () => {
  it('列出目录内容并区分文件', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'b.txt'), 'x');
    const tool = new ListDirTool({ root });
    const result = await tool.execute({}, { sessionId: 's' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('[file] b.txt');
    }
  });

  it('"." 合法指向项目根（真实 trace 里模型就这么写）', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'c.txt'), 'x');
    const tool = new ListDirTool({ root });
    const dot = await tool.execute({ path: '.' }, { sessionId: 's' });
    expect(dot.ok).toBe(true);
    if (dot.ok) {expect(dot.data).toContain('[file] c.txt');}
    const outside = await tool.execute({ path: '..' }, { sessionId: 's' });
    expect(outside.ok).toBe(false);
  });
});

describe('search-file', () => {
  it('按文件名子串搜索', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'report.md'), 'x');
    const tool = new SearchFileTool({ root });
    const result = await tool.execute({ query: 'report' }, { sessionId: 's' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('report.md');
    }
  });
});

describe('遍历自保护与取消配合（文件搜索是同步 IO 密集活）', () => {
  const abortedSignal = (): AbortSignal => {
    const ac = new AbortController();
    ac.abort();
    return ac.signal;
  };

  it('search-file：已取消时不交出不完整清单', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-sf-'));
    created.push(root);
    await writeFile(join(root, 'needle-a.txt'), 'a', 'utf8');
    const tool = new SearchFileTool({ root });
    const r = await tool.execute({ query: 'needle' }, { sessionId: 't', signal: abortedSignal() });
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('取消');}
  });

  it('search-file：扫满条目上限会如实说明，而不是只报无匹配', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-sf-'));
    created.push(root);
    // 造十个目录项，上限设 3：遍历该在中途收手并交代原因。
    for (let i = 0; i < 10; i += 1) {await writeFile(join(root, `f${i}.txt`), 'x', 'utf8');}
    const tool = new SearchFileTool({ root, scanEntryCap: 3 });
    const miss = await tool.execute({ query: '不存在的名字zzz' }, { sessionId: 't' });
    expect(miss.ok).toBe(true);
    if (miss.ok) {expect(miss.data).toContain('已扫满 3 个目录条目');}
    // 正常仓库不该冒出这句（上限未触发时不误报）。
    const wide = new SearchFileTool({ root });
    const hit = await wide.execute({ query: 'f7' }, { sessionId: 't' });
    if (hit.ok) {
      expect(hit.data).toContain('f7.txt');
      expect(hit.data).not.toContain('已扫满');
    }
  });

  it('search-file：命中数达上限也标注可能还有其它匹配', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-sf-'));
    created.push(root);
    for (let i = 0; i < 5; i += 1) {await writeFile(join(root, `same${i}.txt`), 'x', 'utf8');}
    const tool = new SearchFileTool({ root });
    const r = await tool.execute({ query: 'same', max_results: 2 }, { sessionId: 't' });
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.data).toContain('命中上限');}
  });

  it('search-content：已取消时不交出不完整命中', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-sc-'));
    created.push(root);
    await writeFile(join(root, 'note.md'), '包含目标词的一行\n', 'utf8');
    const tool = new SearchContentTool({ root });
    const r = await tool.execute({ query: '目标词' }, { sessionId: 't', signal: abortedSignal() });
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('取消');}
  });

  it('list-dir：单个条目查不到只标注该条，不让整目录读取失败', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-ld-'));
    created.push(root);
    await mkdir(join(root, 'keep'), { recursive: true });
    await writeFile(join(root, 'top.txt'), 'ok', 'utf8');
    // 断链符号链接：readdir 列得出名字，stat 必然 ENOENT——与"刚被并行命令删掉"同一形状。
    await symlink(join(root, 'vanished.bin'), join(root, 'vanished-link'));
    const tool = new ListDirTool({ root });
    const r = await tool.execute({ path: '.' }, { sessionId: 't' });
    expect(r.ok, `断链不该让列目录失败：${r.ok ? '' : r.error}`).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('[gone] vanished-link');
      expect(r.data).toContain('[dir]  keep');       // 同批其它条目照常列出（list-dir 只看一层）
      expect(r.data).toContain('[file] top.txt');
    }
  });
});
