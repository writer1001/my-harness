import { describe, expect, it } from 'vitest';
import { MarkdownStreamRenderer } from '../../src/utils/markdown.js';

/** 恒等渲染：聚焦切块时机，不引入 marked / TTY 依赖。 */
const id = (md: string): string => md;

const stream = (): MarkdownStreamRenderer =>
  new MarkdownStreamRenderer({ enabled: true, render: id });

// 模拟流式喂入：逐段 push 后 flush，返回完整输出。
function feed(chunks: readonly string[], r: MarkdownStreamRenderer): string {
  let out = '';
  for (const chunk of chunks) {out += r.push(chunk);}
  return out + r.flush();
}

describe('MarkdownStreamRenderer 流式切块', () => {
  it('段落以空行为界：空行前的内容才输出', () => {
    const r = stream();
    // 第一段完整（带空行）后才应输出。
    expect(r.push('第一段文字')).toBe('');
    expect(r.push('\n\n')).toBe('第一段文字');
  });

  it('段落之间以空行分隔，收尾冲刷剩余', () => {
    const r = stream();
    const html = feed(['第一段\n\n第二段'], r);
    expect(html).toBe('第一段\n\n第二段');
  });

  it('多段逐块输出并在块间补空行', () => {
    const r = stream();
    const html = feed(['A\n\nB\n\nC'], r);
    expect(html).toBe('A\n\nB\n\nC');
  });

  it('代码围栏必须闭合才输出', () => {
    const r = stream();
    expect(r.push('```js')).toBe('');
    expect(r.push('\nconst a = 1;')).toBe('');
    // 闭合行后仍未换行，该行尚未完整，保守起见不输出。
    expect(r.push('\n```')).toBe('');
    // 闭合行后换行，围栏完整，输出整块。
    expect(r.push('\n')).toBe('```js\nconst a = 1;\n```');
  });

  it('围栏内部空行不当作段落边界', () => {
    const r = stream();
    const html = feed(['```md\n\n内文\n\n```'], r);
    expect(html).toBe('```md\n\n内文\n\n```');
  });

  it('未闭合围栏在 flush 时冲刷剩余', () => {
    const r = stream();
    r.push('```js\nconst a = 1;');
    expect(r.flush()).toBe('```js\nconst a = 1;');
  });

  it('逐字投喂与整段投喂结果一致', () => {
    const markdown = '第一段\n\n```js\ncode\n```\n\n结尾';
    const whole = feed([markdown], stream());
    const chars = feed([...markdown], stream());
    expect(chars).toBe(whole);
  });

  it('未启用时（非 TTY）透传增量、flush 为空', () => {
    const r = new MarkdownStreamRenderer({ enabled: false, render: id });
    expect(r.push('abc\n\ndef')).toBe('abc\n\ndef');
    expect(r.flush()).toBe('');
  });
});
