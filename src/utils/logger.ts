/**
 * logger.ts —— 进程唯一的 stdout / stderr 出口 + 终端样式 + spinner
 *
 * 解决的核心问题：`dsh prompt "…" > report.md` 要求"文件里只有正文"。
 * 因此约定：正文走 stdout、诊断走 stderr，且只能经本文件，别处不得直接写。
 */

/**
 * 所有样式/spinner 的共同开关：目标流是不是终端（isTTY）。
 * 是终端才上色/转圈；被重定向就退化为纯文本/停摆，避免污染文件。
 */
function isTerminal(stream: NodeJS.WriteStream): boolean {return stream.isTTY === true;}

const stdoutIsTTY = isTerminal(process.stdout); // 正文流是否连终端
const stderrIsTTY = isTerminal(process.stderr); // 诊断流是否连终端

/** 生成一个固定的"按需着色"函数：enabled=false 时原样返回。 */
function makeStyle(enabled: boolean, open: string, close: string): (text: string) => string {
  return (text: string): string => (enabled ? `${open}${text}${close}` : text);
}

// ── 真彩色支持 ──

/**
 * 终端是否声明支持 24 位真彩（SGR 38;2）。业界事实标准是看 COLORTERM 环境变量；
 * 不支持时（老 xterm、TERM=dumb 等）回退到最接近的基础 8 色，宁可土一点也不吐乱码。
 */
const supportsTrueColor = (process.env.COLORTERM ?? '') === 'truecolor'
  || (process.env.COLORTERM ?? '') === '24bit';

/** 基础色开/关码对：真彩不可用时的回退终点。 */
type BasePair = readonly [open: string, close: string];
const BASE = {
  red: ['\u001b[31m', '\u001b[39m'],
  green: ['\u001b[32m', '\u001b[39m'],
  yellow: ['\u001b[33m', '\u001b[39m'],
  blue: ['\u001b[34m', '\u001b[39m'],
  magenta: ['\u001b[35m', '\u001b[39m'],
  cyan: ['\u001b[36m', '\u001b[39m'],
  dim: ['\u001b[2m', '\u001b[22m'],
} as const satisfies Record<string, BasePair>;

/** 一个主题色的定义：真彩值 + 非真彩终端下的近似基础色。 */
interface ColorSpec { readonly hex: string; readonly fallback: BasePair; }

/**
 * 调色板（单一事实来源，两条流共用）：
 * 前 6 色为项目主题色（teal/cream/sun/salmon/coral/steel，青-日-鲑鱼系），
 * 后 6 色为补齐色相环缺口的同气质扩展（薄荷/兰紫/玫红/天蓝/琥珀/石板灰）。
 * 注意：cream/sun 在浅色主题终端上对比度偏低，宜点缀不宜成段。
 *
 * 配色语义规范（全仓呈现面遵守：终端播报与面板网页同一口径）——颜色必须携带语义，
 * 每行 ≤ 3 色，bold 优先于彩色，正文与数据永不上色：
 *   teal   结构锚点：轮次标记、`agent >`、logo、表格首列、链接
 *   slate  周边注脚：耗时/token/体量/会话ID/目录（非真彩环境退回 dim，层次不变）
 *   green  成功与收敛：✓、“最终回答”
 *   amber  进行中与临界：工具参数摘要（“正在干什么”）、轮次上限、诊断标签
 *   rose   失败：✗、错误文案
 *   orchid 会话元信息：上下文播报、标题
 *   sky    中性计数：“N 个工具调用”、`you >` 这类非成败非注脚的统计
 * 禁用：cream/sun/salmon/coral/mint/steel——存在是为补齐色相环，不是到处可用
 * （test/architecture.test.ts 卡住这一条）。例外：代码围栏内的语法高亮用 marked-terminal
 * 默认主题（蓝关键字/青数字等），那是内容级的自成体系语义，不占用本 UI 调色板。
 */
const palette = {
  teal: { hex: '#08d9d6', fallback: BASE.cyan }, // 主题青：强调、链接感
  cream: { hex: '#eaffd0', fallback: BASE.green }, // 米白绿：极浅点缀
  sun: { hex: '#fce38a', fallback: BASE.yellow }, // 日光黄：提醒、待办
  salmon: { hex: '#f38181', fallback: BASE.red }, // 鲑红：温和的负反馈
  coral: { hex: '#f08a5d', fallback: BASE.red }, // 珊瑚橙：进行中、警告
  steel: { hex: '#3090a1', fallback: BASE.cyan }, // 钢青：次级结构信息
  mint: { hex: '#95e1d3', fallback: BASE.cyan }, // 薄荷：teal 的浅伴色
  orchid: { hex: '#aa96da', fallback: BASE.magenta }, // 兰紫：摘要/元信息
  rose: { hex: '#e05c6b', fallback: BASE.red }, // 玫红：强调错误
  sky: { hex: '#7dc4e4', fallback: BASE.blue }, // 天蓝：普通信息
  amber: { hex: '#ffbf69', fallback: BASE.yellow }, // 琥珀：耗时、临界值
  slate: { hex: '#8d99ae', fallback: BASE.dim }, // 石板灰：弱化注脚
} as const satisfies Record<string, ColorSpec>;

/** 调色板键名，供类型收窄（Record<PaletteName, …>）。 */
export type PaletteName = keyof typeof palette;

/** 从 #rrggbb 生成真彩样式；非真彩终端回退基础色；非 TTY 一律原样。 */
function makeHexStyle(enabled: boolean, spec: ColorSpec): (text: string) => string {
  if (!enabled) {return (text: string): string => text;}
  if (!supportsTrueColor) {return makeStyle(true, spec.fallback[0], spec.fallback[1]);}
  const n = Number.parseInt(spec.hex.slice(1), 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return makeStyle(true, `\u001b[38;2;${r};${g};${b}m`, '\u001b[39m');
}

/** 按目标流的 TTY 状态整版实例化调色板。 */
function makePalette(isTTY: boolean): Record<PaletteName, (text: string) => string> {
  const entries = Object.entries(palette) as Array<[PaletteName, ColorSpec]>;
  const styles = entries.map(([name, spec]) => [name, makeHexStyle(isTTY, spec)] as const);
  return Object.fromEntries(styles) as Record<PaletteName, (text: string) => string>;
}

/** 正文样式（bold/dim/下划线 + 常用色 + 调色板）。 */
export const stdoutStyle = {
  bold: makeStyle(stdoutIsTTY, '\u001b[1m', '\u001b[22m'),
  dim: makeStyle(stdoutIsTTY, '\u001b[2m', '\u001b[22m'),
  underline: makeStyle(stdoutIsTTY, '\u001b[4m', '\u001b[24m'),
  red: makeStyle(stdoutIsTTY, '\u001b[31m', '\u001b[39m'),
  green: makeStyle(stdoutIsTTY, '\u001b[32m', '\u001b[39m'),
  yellow: makeStyle(stdoutIsTTY, '\u001b[33m', '\u001b[39m'),
  blue: makeStyle(stdoutIsTTY, '\u001b[34m', '\u001b[39m'),
  magenta: makeStyle(stdoutIsTTY, '\u001b[35m', '\u001b[39m'),
  cyan: makeStyle(stdoutIsTTY, '\u001b[36m', '\u001b[39m'),
  ...makePalette(stdoutIsTTY),
};

/** 诊断样式（同上，只是开关看的是 stderr 是不是终端）。 */
export const stderrStyle = {
  bold: makeStyle(stderrIsTTY, '\u001b[1m', '\u001b[22m'),
  dim: makeStyle(stderrIsTTY, '\u001b[2m', '\u001b[22m'),
  red: makeStyle(stderrIsTTY, '\u001b[31m', '\u001b[39m'),
  green: makeStyle(stderrIsTTY, '\u001b[32m', '\u001b[39m'),
  yellow: makeStyle(stderrIsTTY, '\u001b[33m', '\u001b[39m'),
  magenta: makeStyle(stderrIsTTY, '\u001b[35m', '\u001b[39m'),
  cyan: makeStyle(stderrIsTTY, '\u001b[36m', '\u001b[39m'),
  ...makePalette(stderrIsTTY),
};

/** "回车 + 清整行"：用于抹掉 spinner 驻留的那一行。 */
const CLEAR_LINE = '\r\u001b[2K';

/** 正文（整行）：一份完整回答、帮助、欢迎框都走它。 */
export function writeAnswer(text: string): void {
  process.stdout.write(`${text}\n`);
}

/** 正文（裸写、不换行）：流式逐字拼写用。 */
export function writeRaw(text: string): void {
  process.stdout.write(text);
}

/**
 * 诊断（stderr），格式 `[scope] 内容`。
 * 若 spinner 正在驻留，先清掉它、写完诊断行后再重绘，让 spinner 停到最底行。
 */
export function diag(scope: string, message: string): void {
  clearSpinnerLine();
  process.stderr.write(`${stderrStyle.amber(`[${scope}]`)} ${message}\n`);
  repaintSpinner();
}

/** 错误（stderr，套玫红），其余同 diag。 */
export function writeError(message: string): void {
  clearSpinnerLine();
  process.stderr.write(`${stderrStyle.rose(message)}\n`);
  repaintSpinner();
}

/**
 * 预着色的诊断行（stderr）：调用方自行用 stderrStyle 组合颜色，本函数只负责
 * spinner 避让与换行。面向"多色样式、不加框线字符"的结构化进度展示。
 */
export function writeLine(line: string): void {
  clearSpinnerLine();
  process.stderr.write(`${line}\n`);
  repaintSpinner();
}

// ── spinner ──
// Braille 圆点旋转帧；非 TTY 下所有函数 no-op，绝不污染重定向输出。
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

let spinnerTimer: NodeJS.Timeout | undefined;
let spinnerFrame = 0;
let spinnerMessage = '';

/** 清掉 spinner 当前驻留行（只有 spinner 在跑时才清）。 */
function clearSpinnerLine(): void {
  if (!stderrIsTTY || spinnerTimer === undefined) {return;}
  process.stderr.write(CLEAR_LINE);
}

/** 画一帧：`\r` 回行首、写帧符号 + 消息，下一帧覆盖上一帧形成动画。
 * 帧符号用主题青、消息石板灰——spinner 是环境音不是信息，颜色要轻。 */
function paintSpinner(): void {
  if (!stderrIsTTY) {return;}
  const frame = SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length] ?? '.';
  process.stderr.write(`\r${stderrStyle.teal(frame)} ${stderrStyle.slate(spinnerMessage)}`);
}

/** 若 spinner 在跑，立即重画一次（diag/writeError 写完后恢复驻留）。 */
function repaintSpinner(): void {
  if (spinnerTimer !== undefined) {
    paintSpinner();
  }
}

/** 启动 spinner：先停旧的，再每 128ms 刷一帧。 */
export function startSpinner(message: string): void {
  if (!stderrIsTTY) {return;}
  stopSpinner();
  spinnerMessage = message;
  spinnerFrame = 0;
  paintSpinner();
  spinnerTimer = setInterval(() => {
    spinnerFrame += 1;
    paintSpinner();
  }, 128);
}

/** 停止 spinner 并清行（幂等：未在运行时不清行，避免抹掉已写出的正文）。 */
export function stopSpinner(): void {
  if (spinnerTimer === undefined) {return;}
  clearInterval(spinnerTimer);
  spinnerTimer = undefined;
  if (stderrIsTTY) {
    process.stderr.write(CLEAR_LINE);
  }
}
