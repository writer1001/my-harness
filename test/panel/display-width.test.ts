/**
 * display-width.test.ts —— 终端列宽这把尺子
 *
 * 为什么单独钉：displayWidth 是四个呈现面共用的尺（help 表格、欢迎框、trace 列表、
 * 标题长度校验）。它错一列不崩也不报错，只让版面歪掉或让超宽标题过校验——属静默劣化，
 * 没人会当 bug 去查，因此只能靠断言守住。
 *
 * emoji 那组是本轮补的回归：原表只列 CJK 区间，带表情的标题按 1 列算，
 * "不超 40 显示列"的闸门于是放过实际撑宽版面的名字。
 */
import { describe, expect, it } from 'vitest';
import { displayWidth, padDisplay, truncateToWidth } from '../../src/utils/display.js';

describe('displayWidth', () => {
  it('半角 1 列；CJK、全角形式与 CJK 标点 2 列', () => {
    expect(displayWidth('abc')).toBe(3);
    expect(displayWidth('中文')).toBe(4);
    expect(displayWidth('１２３')).toBe(6);   // 全角数字
    expect(displayWidth('　')).toBe(2);       // 全角空格
    expect(displayWidth('《》')).toBe(4);     // CJK 标点
  });

  it('ANSI 序列不占显示列：列宽必须按剥色后的串算', () => {
    expect(displayWidth('\u001b[31m红\u001b[39m')).toBe(2);
    expect(displayWidth('\u001b[38;2;69;224;211m青\u001b[39m')).toBe(2);
  });

  it('emoji 计 2 列（回归：表里没有 emoji 段时算 1 列，带表情的标题会放过校验）', () => {
    for (const face of ['😀', '🎬', '📄', '🧪']) {expect(displayWidth(face), face).toBe(2);}
    expect(displayWidth('报告😀')).toBe(6);
  });

  it('Ambiguous 符号按单列：这是有意取舍，钉住防被顺手改成双列', () => {
    for (const mark of ['✓', '✗', '⚠', '⊘', '↳', '›']) {expect(displayWidth(mark), mark).toBe(1);}
  });
});

describe('padDisplay 与 truncateToWidth', () => {
  it('补空格按显示列而非字符数', () => {
    expect(padDisplay('中文', 6)).toBe('中文  ');
    expect(padDisplay('🎬', 4)).toBe('🎬  ');
    expect(padDisplay('已经够宽', 2)).toBe('已经够宽');   // 只补不截
  });

  it('截断不切出半个宽字符，且结果不超上限', () => {
    expect(truncateToWidth('一二三', 4)).toBe('一二');
    expect(truncateToWidth('🎬🎬🎬', 4)).toBe('🎬🎬');
    expect(truncateToWidth('a🎬b', 2)).toBe('a');        // 装得下 a，装不下后面那 2 列
    expect(displayWidth(truncateToWidth('中文😀test', 5))).toBeLessThanOrEqual(5);
  });
});
