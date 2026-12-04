import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveDirWithin, resolveWithin, safeRelativeFilename } from '../src/implementations/tools/support/path-safety.js';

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
