/**
 * file-edit-tool.test.ts —— 就地编辑工具的 IO 与闸门
 *
 * 替换的定位逻辑已在 text-patch 单测覆盖，这里只测工具该管的事：路径闸门、凭据拒写、
 * 文件不存在、体积上限、真的落盘、以及"未改成功时文件必须一个字节没动"。
 * 最后一条最要紧：部分写入会让文件处于半改状态，比失败难收拾。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileEditTool } from '../../src/implementations/tools/fs/file-edit-tool.js';

const ctx = { sessionId: 's' };
const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function root(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-edit-'));
  created.push(dir);
  return dir;
}

describe('FileEditTool 成功路径', () => {
  it('替换后文件真的变了', async () => {
    const dir = await root();
    await writeFile(join(dir, 'a.txt'), 'hello world\nsecond\n', 'utf8');
    const tool = new FileEditTool({ root: dir });

    const r = await tool.execute({ filename: 'a.txt', old_string: 'hello world', new_string: 'bye world' }, ctx);
    expect(r.ok).toBe(true);
    expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('bye world\nsecond\n');
  });

  it('append 模式不需要 old_string', async () => {
    const dir = await root();
    await writeFile(join(dir, 'notes.md'), '# 标题\n正文\n', 'utf8');
    const r = await new FileEditTool({ root: dir }).execute({ filename: 'notes.md', mode: 'append', new_string: '- 新增一条' }, ctx);
    expect(r.ok).toBe(true);
    expect(await readFile(join(dir, 'notes.md'), 'utf8')).toContain('- 新增一条');
  });

  it('可改嵌套目录里的文件', async () => {
    const dir = await root();
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'x.ts'), 'const v = 1;\n', 'utf8');
    const r = await new FileEditTool({ root: dir }).execute({ filename: 'src/x.ts', old_string: '1', new_string: '2' }, ctx);
    expect(r.ok).toBe(true);
    expect(await readFile(join(dir, 'src', 'x.ts'), 'utf8')).toBe('const v = 2;\n');
  });
});

describe('闸门与失败语义', () => {
  it('凭据文件拒写：否则读侧拉黑可被直接覆盖绕过', async () => {
    const dir = await root();
    await writeFile(join(dir, 'config.json'), '{"search":{"apiKey":"sk-keep"}}', 'utf8');
    const tool = new FileEditTool({ root: dir });

    const r = await tool.execute({ filename: 'config.json', old_string: 'sk-keep', new_string: 'sk-stolen' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('含凭据');}
    // 关键：失败必须一个字节没动
    expect(await readFile(join(dir, 'config.json'), 'utf8')).toContain('sk-keep');
  });

  it('.env 与 cookies 类同样拒写', async () => {
    const dir = await root();
    await mkdir(join(dir, 'input'), { recursive: true });
    for (const [name, content] of [['.env', 'KEY=1\n'], ['input/cookies.txt', '# cookie\n']] as Array<[string, string]>) {
      await writeFile(join(dir, name), content, 'utf8');
      const r = await new FileEditTool({ root: dir }).execute({ filename: name, mode: 'append', new_string: 'x' }, ctx);
      expect(r.ok, name).toBe(false);
      if (!r.ok) {expect(r.error, name).toContain('含凭据');}
      expect(await readFile(join(dir, name), 'utf8'), name).toBe(content);   // 没被动过
    }
  });

  it('名单锚在根目录：子目录里的同名普通文件照常可改', async () => {
    const dir = await root();
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'config.json'), '{"a":1}', 'utf8');
    const r = await new FileEditTool({ root: dir }).execute({ filename: 'src/config.json', old_string: '1', new_string: '2' }, ctx);
    expect(r.ok).toBe(true);
    expect(await readFile(join(dir, 'src', 'config.json'), 'utf8')).toBe('{"a":2}');
  });

  it('越界路径被拒（绝对路径与上级段）', async () => {
    const dir = await root();
    const tool = new FileEditTool({ root: dir });
    expect((await tool.execute({ filename: '../escape.txt', old_string: 'a', new_string: 'b' }, ctx)).ok).toBe(false);
    expect((await tool.execute({ filename: '/etc/hosts', old_string: 'a', new_string: 'b' }, ctx)).ok).toBe(false);
  });

  it('文件不存在：指向 file-write 而不是静默新建', async () => {
    const dir = await root();
    const r = await new FileEditTool({ root: dir }).execute({ filename: 'nope.md', old_string: 'a', new_string: 'b' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('文件不存在');
      expect(r.error).toContain('file-write');
    }
  });

  it('超过体积上限拒绝整读改写', async () => {
    const dir = await root();
    await writeFile(join(dir, 'big.txt'), 'x'.repeat(5000), 'utf8');
    const r = await new FileEditTool({ root: dir, maxEditBytes: 1000 })
      .execute({ filename: 'big.txt', old_string: 'xxx', new_string: 'y' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('文件过大');}
  });

  it('替换失败时文件保持原样（不存在半改状态）', async () => {
    const dir = await root();
    const before = 'dup\nDup\n'.repeat(3);
    await writeFile(join(dir, 'd.txt'), before, 'utf8');
    const r = await new FileEditTool({ root: dir }).execute({ filename: 'd.txt', old_string: 'dup', new_string: 'x' }, ctx);
    expect(r.ok).toBe(false);
    expect(await readFile(join(dir, 'd.txt'), 'utf8')).toBe(before);
  });

  it('未知键被显式拒绝（模型面参数命名纪律）', async () => {
    const dir = await root();
    await writeFile(join(dir, 'a.txt'), 'z', 'utf8');
    const r = await new FileEditTool({ root: dir }).execute({ filename: 'a.txt', oldString: 'z', new_string: 'y' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('oldString');}
  });

  it('自声明 timeoutMs 低于全局兜底（本地读写本该快）', () => {
    expect(new FileEditTool({}).timeoutMs).toBeLessThan(600_000);
  });
});
