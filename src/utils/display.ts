/**
 * 终端显示宽度工具。
 * 终端里中文/全角字符占 2 列，但 JS 的 .length 只算 1，计算列宽必须用可视列数。
 */

/**
 * 无争议的宽字符：CJK 各区间、全角形式、emoji 主段。
 *
 * emoji 必须列进来——会话标题是模型与用户给的，带 emoji 很常见，漏算一列会让
 * "标题不超 40 显示列"的校验放过实际撑宽版面的名字，也会让补空格对齐全歪。
 *
 * 故意不算宽的：U+2600–U+27BF 一类符号（✓ ✗ ⚠ 等）。Unicode 给它们的是
 * "Ambiguous"——在 CJK 字体下单列还是双列随终端而变，没有正确答案。本仓拿它们做
 * 前缀点缀而非正文，按单列计是错得最小的那一侧；真要精确只能问终端，而不值得。
 */
function isWide(char: string): boolean {
  return /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|\uD83E[\uDC00-\uDFFF]/.test(char);
}

/** 可视宽度：先剥离 ANSI 序列，再把全角字符计 2 列。 */
export function displayWidth(text: string): number {
  const plain = text.replace(/\u001b\[[0-9;]*m/g, '');
  let width = 0;
  for (const char of plain) width += isWide(char) ? 2 : 1;
  return width;
}

/** 在末尾补空格，使可视宽度达到 target（中文混排对齐用）。 */
export function padDisplay(text: string, target: number): string {
  return `${text}${' '.repeat(Math.max(0, target - displayWidth(text)))}`;
}

/** 按**可视列宽**截断（字符数截断会因全角字符实际超宽）；不补省略号，由调用方决定尾巴。 */
export function truncateToWidth(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) {return text;}
  let width = 0;
  let out = '';
  for (const char of text) {
    const cw = displayWidth(char);
    if (width + cw > maxWidth) {break;}
    out += char;
    width += cw;
  }
  return out;
}
