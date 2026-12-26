/**
 * text-patch.test.ts —— 文本补丁纯逻辑
 *
 * 这里钉的是 file-edit 的立场：宁可不改，也不能改错地方。所以 0 命中与多命中都必须失败，
 * 且失败信息要够模型下一轮自己修正。CRLF 一节是本仓的真实陷阱（README 与多数源文件是 CRLF）。
 */
import { describe, expect, it } from 'vitest';
import { applyPatch } from '../../src/implementations/tools/support/text-patch.js';

const SRC = [
  'line one',
  'const a = 1;',
  'line three',
  'line four',
].join('\n');

describe('replace：唯一匹配是硬条件', () => {
  it('命中一处即替换，并报告行号与上下文', () => {
    const r = applyPatch(SRC, { mode: 'replace', oldString: 'line three', newString: 'LINE 3' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toContain('LINE 3');
      expect(r.text).not.toContain('line three');
      expect(r.report).toContain('第 3 行');
      expect(r.report).toContain('const a = 1;');   // 上下文带上了邻近行，模型能确认改对了地方
    }
  });

  it('命中 0 次：报错带总行数、开头样例与下一步指引', () => {
    const r = applyPatch(SRC, { mode: 'replace', oldString: 'nonexistent thing', newString: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('未找到');
      expect(r.error).toContain('共 4 行');
      expect(r.error).toContain('line one');
      expect(r.error).toContain('file-read');
    }
  });

  it('命中多次：拒绝并列出出现行号，绝不只改第一处', () => {
    const dup = ['a', 'dup', 'b', 'dup', 'c'].join('\n');
    const r = applyPatch(dup, { mode: 'replace', oldString: 'dup', newString: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('出现了 2 次');
      expect(r.error).toContain('第 2 行');
      expect(r.error).toContain('第 4 行');
      expect(r.error).toContain('扩大 old_string');
    }
  });

  it('old_string 与 new_string 相同：拒绝空转', () => {
    const r = applyPatch(SRC, { mode: 'replace', oldString: 'line one', newString: 'line one' });
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('不会改变任何东西');}
  });

  it('空 old_string 不许当"整篇替换"用，并指向正确工具', () => {
    const r = applyPatch(SRC, { mode: 'replace', oldString: '', newString: 'everything else' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('file-write');
      expect(r.error).toContain('append');
    }
  });
});

describe('replace：删除与多行', () => {
  it('new_string 为空即删除该片段', () => {
    const r = applyPatch(SRC, { mode: 'replace', oldString: 'line three\n', newString: '' });
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.text.split('\n')).toHaveLength(3);}
  });

  it('多行片段替换：报告行数变化', () => {
    const r = applyPatch(SRC, { mode: 'replace', oldString: 'line three\nline four', newString: 'a\nb\nc' });
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.report).toContain('2 行 → 3 行');}
  });

  it('等行数改写报"改写 N 行"', () => {
    const r = applyPatch(SRC, { mode: 'replace', oldString: 'line three\nline four', newString: 'L3\nL4' });
    if (!r.ok) {throw new Error('应成功');}
    expect(r.report).toContain('改写 2 行');
  });
});

describe('CRLF 归一化（本仓真实陷阱）', () => {
  const CRLF = 'first\r\nsecond\r\nthird\r\n';

  it('文件是 CRLF、old_string 用 LF 也能命中（单行本就直接匹配，不需归一化）', () => {
    const r = applyPatch(CRLF, { mode: 'replace', oldString: 'second', newString: 'SECOND' });
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.text).toBe('first\r\nSECOND\r\nthird\r\n');}
  });

  it('多行片段靠 LF 匹配 CRLF 文件，写回保留 CRLF 且不统一全文行尾', () => {
    const r = applyPatch(CRLF, { mode: 'replace', oldString: 'first\nsecond', newString: 'one\ntwo' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe('one\r\ntwo\r\nthird\r\n');
      expect(r.report).toContain('CRLF');   // 明说了这一发是靠归一化命中的
    }
  });

  it('LF 文件不会被塞进 CRLF', () => {
    const r = applyPatch('a\nb\n', { mode: 'replace', oldString: 'b', newString: 'B' });
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.text).toBe('a\nB\n');}
  });

  it('old_string 本身就写了 \r 时不做归一化重试（避免猜错意图）', () => {
    const r = applyPatch('x\ny\n', { mode: 'replace', oldString: 'x\r\ny', newString: 'z' });
    expect(r.ok).toBe(false);
  });
});

describe('append', () => {
  it('原文末尾无换行时补一个接缝', () => {
    const r = applyPatch('a\nb', { mode: 'append', newString: 'c' });
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.text).toBe('a\nb\nc\n');}
  });

  it('原文末尾多余空行被收敛成一个', () => {
    const r = applyPatch('a\n\n\n', { mode: 'append', newString: 'b' });
    if (!r.ok) {throw new Error('应成功');}
    expect(r.text).toBe('a\nb\n');
  });

  it('空文件也能追加', () => {
    const r = applyPatch('', { mode: 'append', newString: 'first line' });
    if (!r.ok) {throw new Error('应成功');}
    expect(r.text).toBe('first line\n');
  });

  it('new_string 为空拒绝', () => {
    const r = applyPatch('a\n', { mode: 'append', newString: '' });
    expect(r.ok).toBe(false);
  });

  it('报告行数变化', () => {
    const r = applyPatch('a\nb\n', { mode: 'append', newString: 'c\nd' });
    if (!r.ok) {throw new Error('应成功');}
    expect(r.report).toContain('追加 2 行');
    expect(r.report).toContain('现 4 行');
  });
});
