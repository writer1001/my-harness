import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InputReadTool } from '../../src/implementations/tools/fs/input-read-tool.js';
import { FileReadTool } from '../../src/implementations/tools/fs/file-read-tool.js';
import { FileWriteTool } from '../../src/implementations/tools/fs/file-write-tool.js';
import { readManifest } from '../../src/implementations/tools/support/manifest.js';
import { writeFile } from 'node:fs/promises';

const ctx = { sessionId: 'test' };
const created: string[] = [];

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-io-'));
  created.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('InputReadTool（input-read）', () => {
  it('读取 inputDir 内文件并截断超长', async () => {
    const dir = await tempRoot();
    await writeFile(join(dir, '素材.txt'), 'x'.repeat(200), 'utf8');
    const tool = new InputReadTool({ inputDir: dir });
    const result = await tool.execute({ filename: '素材.txt', max_chars: 50 }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.startsWith('x'.repeat(50))).toBe(true);
      expect(result.data).toContain('[已截断，超出 150 字符]');
    }
  });

  it('越界路径被拒（Zod 第一道即拦截 .. 段）', async () => {
    const dir = await tempRoot();
    const tool = new InputReadTool({ inputDir: dir });
    const r = await tool.execute({ filename: '../secret.txt' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('Invalid arguments');}
  });

  it('非法参数（绝对路径 / 不存在）明确报错', async () => {
    const dir = await tempRoot();
    const tool = new InputReadTool({ inputDir: dir });
    expect((await tool.execute({ filename: '/etc/passwd' }, ctx)).ok).toBe(false);
    expect((await tool.execute({ filename: 'nope.txt' }, ctx)).ok).toBe(false);
  });
});

describe('FileReadTool 体积预检（D3）', () => {
  it('超过 maxFileMb 拒绝读取', async () => {
    const dir = await tempRoot();
    await writeFile(join(dir, 'big.txt'), Buffer.alloc(150_000), 'utf8');
    const tool = new FileReadTool({ root: dir, maxFileMb: 0.1 }); // 100KB 上限
    const r = await tool.execute({ filename: 'big.txt' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('超过读取上限');}
  });
});

describe('FileWriteTool 记账（D1）', () => {
  it('写成功后 manifest 多一行 write:// 记录', async () => {
    const dir = await tempRoot();
    const tool = new FileWriteTool({ root: dir });
    const r = await tool.execute({ filename: 'output/text/report.md', content: '# 标题\n正文' }, ctx);
    expect(r.ok).toBe(true);
    const entries = await readManifest(dir);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      via: 'file-write', url: 'write://output/text/report.md',
      path: 'output/text/report.md', kind: 'text',
    });
    expect(entries[0]?.bytes).toBe(Buffer.byteLength('# 标题\n正文', 'utf8'));
  });
});
