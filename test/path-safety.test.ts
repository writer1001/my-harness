import { resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveDirWithin, resolveWithin, safeRelativeFilename, withinRoot } from '../src/implementations/tools/support/path-safety.js';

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
