import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileWriteTool } from '../src/implementations/tools/fs/file-write-tool.js';
import { FileReadTool } from '../src/implementations/tools/fs/file-read-tool.js';
import { ListDirTool } from '../src/implementations/tools/fs/list-dir-tool.js';
import { SearchFileTool } from '../src/implementations/tools/fs/search-file-tool.js';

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
