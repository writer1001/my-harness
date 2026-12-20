import { mkdtemp, mkdir, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDirWithin, resolveWithin, safeRelativeFilename, withinRoot } from '../src/implementations/tools/support/path-safety.js';

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('safeRelativeFilename', () => {
  const schema = safeRelativeFilename('文件名');

  it('接受普通相对名', () => {
    expect(schema.safeParse('report.md').success).toBe(true);
    expect(schema.safeParse('a/b/c.txt').success).toBe(true);
  });

  it('拒绝绝对路径', () => {
    expect(schema.safeParse('/etc/passwd').success).toBe(false);
  });

  it('拒绝 Windows 盘符', () => {
    expect(schema.safeParse('C:/x.txt').success).toBe(false);
  });

  it('拒绝 .. 段', () => {
    expect(schema.safeParse('../secret').success).toBe(false);
    expect(schema.safeParse('a/../../secret').success).toBe(false);
  });

  it('拒绝 NUL 字符', () => {
    expect(schema.safeParse('a\0b').success).toBe(false);
  });
});

describe('resolveWithin', () => {
  const base = resolve('/tmp/sandbox');

  it('目录内返回绝对路径', () => {
    expect(resolveWithin(base, 'a.txt')).toBe(resolve(base, 'a.txt'));
  });

  it('越界返回 undefined', () => {
    expect(resolveWithin(base, '../secret')).toBeUndefined();
    expect(resolveWithin(base, '/etc/passwd')).toBeUndefined();
  });

  it('目录本身视为越界', () => {
    expect(resolveWithin(base, '.')).toBeUndefined();
  });
});

describe('resolveDirWithin（目录参数专用）', () => {
  const base = resolve('/tmp/sandbox');

  it('"." / "./" / 缺省 / 归约回根的写法都落在根', () => {
    expect(resolveDirWithin(base, '.')).toBe(base);
    expect(resolveDirWithin(base, './')).toBe(base);
    expect(resolveDirWithin(base, undefined)).toBe(base);
    expect(resolveDirWithin(base, '')).toBe(base);
    expect(resolveDirWithin(base, 'src/..')).toBe(base);
  });

  it('子目录正常解析；逃逸仍拒', () => {
    expect(resolveDirWithin(base, 'src')).toBe(resolve(base, 'src'));
    expect(resolveDirWithin(base, '../x')).toBeUndefined();
    expect(resolveDirWithin(base, '/etc')).toBeUndefined();
  });
});

describe('符号链接越界（闸门用真实路径核对）', () => {
  it('目标自身是符号链接指向根外：拒绝读写', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-sym-'));
    made.push(root);
    const outside = await mkdtemp(join(tmpdir(), 'myharness-out-'));
    made.push(outside);
    await writeFile(join(outside, 'secret.txt'), 'secret', 'utf8');
    await symlink(join(outside, 'secret.txt'), join(root, 'leak.txt'), 'file');

    expect(resolveWithin(root, 'leak.txt')).toBeUndefined();
    expect(withinRoot(root, 'leak.txt').ok).toBe(false);
  });

  it('中间目录是符号链接指向根外：拒绝', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-sym-'));
    made.push(root);
    const outside = await mkdtemp(join(tmpdir(), 'myharness-out-'));
    made.push(outside);
    await mkdir(join(outside, 'text'));
    await writeFile(join(outside, 'text', 'secret.txt'), 'secret', 'utf8');
    await symlink(join(outside, 'text'), join(root, 'text'), 'dir');

    expect(resolveWithin(root, 'text/secret.txt')).toBeUndefined();
    expect(withinRoot(root, 'text/secret.txt').ok).toBe(false);
    expect(resolveDirWithin(root, 'text')).toBeUndefined();
  });

  it('目录内的普通符号链接仍可用：闸门只拒越界，不拒一切链接', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-sym-'));
    made.push(root);
    await mkdir(join(root, 'output'));
    await writeFile(join(root, 'output', 'a.txt'), 'a', 'utf8');
    await symlink(join(root, 'output', 'a.txt'), join(root, 'b.txt'), 'file');

    expect(resolveWithin(root, 'b.txt')).toBe(resolve(root, 'b.txt'));
  });
});

describe('基准目录自身的形态', () => {
  it('基准是相对路径时也要能落到目录内（不归一基准会让一切合法路径被判越界）', () => {
    const target = resolveWithin('output', 'note.md');
    expect(target).toBeDefined();
    if (target !== undefined) {
      expect(target.endsWith(`output${sep}note.md`)).toBe(true);
      expect(target.startsWith(resolve('.'))).toBe(true);   // 出口恒为绝对路径
    }
    expect(withinRoot('output', 'note.md').ok).toBe(true);
    // 归一基准不等于放松闸门：越界照旧越界
    expect(resolveWithin('output', '../etc/passwd')).toBeUndefined();
    expect(withinRoot('output', '../note.md').ok).toBe(false);
  });

  it('目录版闸门把 "."、空串与省略都归约到同一个绝对根', () => {
    const base = resolve('output');
    expect(resolveDirWithin('output', '.')).toBe(base);
    expect(resolveDirWithin('output', '')).toBe(base);
    expect(resolveDirWithin('output', undefined)).toBe(base);
    expect(resolveDirWithin('output', 'src/..')).toBe(base);
  });
});
