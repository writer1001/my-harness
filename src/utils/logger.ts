/**
 * logger.ts —— 进程唯一的 stdout / stderr 出口 + 终端样式 + spinner
 *
 * 解决的核心问题：`dsh prompt "…" > report.md` 要求"文件里只有正文"。
 * 因此约定：正文走 stdout、诊断走 stderr，且只能经本文件，别处不得直接写。
 */
import { writeSync } from 'node:fs';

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
 * 调色板（单一事实来源，两条流共用）。呈现假定暗底：终端多为深色，面板主题已定死深色。
 * 例外：代码围栏内的语法高亮沿用 marked-terminal 默认主题，那是内容自带的语义体系，
 * 不占用也不受限于本调色板。
 *
 * 配色语义规范（全仓呈现面同一口径：终端播报与面板网页同源）——颜色必须携带语义，
 * 每行 ≤ 3 色，bold 优先于彩色，正文与数据永不上色。常设呈现只用青-紫-蓝冷色系，
 * **暖色是警报专用**：屏幕上出现橙红，就意味着有东西需要注意——这比到处点缀暖色信息量大。
 *   teal   品牌锚点：logo、`▸ 轮 N`、链接、表格标题列、spinner 帧
 *   sky    播报主角：工具名、`you >`、中性计数"N 个工具调用"
 *   orchid 会话元信息：标题、改名、`· 上下文`
 *   green  成功与收敛：✓、"最终回答"
 *   slate  注脚：耗时/token/体量/会话ID——浅雾蓝，仍是低注意力色，但偏冷不脏
 *   amber  ⚠ 警告与临界专用：轮次上限、diag 标签——日常播报不许碰
 *   rose   ⚠ 失败专用：✗、错误文案
 * 禁用：cream/sun/salmon/coral/mint/steel——存在是为补齐色相环，不是到处可用
 * （test/architecture.test.ts 卡住这一条）。
 */
const palette = {
  // 语义色：暗底上全部取高明度，既不沉底也不糊成一片
  teal: { hex: '#45e0d3', fallback: BASE.cyan }, // 亮水青
  sky: { hex: '#7cc7ff', fallback: BASE.cyan }, // 浅天蓝
  orchid: { hex: '#c0a8ff', fallback: BASE.magenta }, // 浅鸢尾紫
  green: { hex: '#7ee787', fallback: BASE.green }, // 薄荷绿（冷向）
  slate: { hex: '#a6b8d4', fallback: BASE.dim }, // 浅雾蓝
  amber: { hex: '#fbc860', fallback: BASE.yellow }, // 亮琥黄：仅警告
  rose: { hex: '#ff8d8d', fallback: BASE.red }, // 浅珊瑚红：仅失败
  // 禁用色：补色环用，不参与呈现
  cream: { hex: '#eaffd0', fallback: BASE.green }, // 米白绿：浅色底才成立
  sun: { hex: '#fce38a', fallback: BASE.yellow },
  salmon: { hex: '#f38181', fallback: BASE.red },
  coral: { hex: '#f08a5d', fallback: BASE.red },
  steel: { hex: '#3090a1', fallback: BASE.cyan }, // 暗底上沉底
  mint: { hex: '#95e1d3', fallback: BASE.cyan },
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

/** 正文样式（bold/dim/下划线 + 基础色 + 调色板；green 只在调色板定义，不重复列基础色）。 */
export const stdoutStyle = {
  bold: makeStyle(stdoutIsTTY, '\u001b[1m', '\u001b[22m'),
  dim: makeStyle(stdoutIsTTY, '\u001b[2m', '\u001b[22m'),
  underline: makeStyle(stdoutIsTTY, '\u001b[4m', '\u001b[24m'),
  red: makeStyle(stdoutIsTTY, '\u001b[31m', '\u001b[39m'),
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
 * 正文（同步写、整行）：仅限"写完必须立刻退进程"的收尾场合（bench 结果标记）。
 * 普通 writeAnswer 走流层——管道上的写入是异步排队的，紧接着 process.exit 有截尾风险；
 * 评测里结果块被截掉等于整题作废。writeSync 直接打 fd 1，返回即落盘。
 * 出口仍然只有本文件（stdout/stderr 单口纪律不变）。
 */
export function writeAnswerSync(text: string): void {
  writeSync(1, `${text}\n`, null, 'utf8');
}

/**
 * 诊断（stderr），格式 `[scope] 内容`，scope 标签用琥黄——诊断是警报家族，
 * 与常设冷色播报区分开。若 spinner 正在驻留，先清掉它、写完再重绘，让 spinner 停到最底行。
 */
export function diag(scope: string, message: string): void {
  clearSpinnerLine();
  process.stderr.write(`${stderrStyle.amber(`[${scope}]`)} ${message}\n`);
  repaintSpinner();
}

/** 错误（stderr，套浅珊瑚红），其余同 diag。 */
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
 * 帧符号用品牌青、消息用注脚蓝——spinner 是环境音不是信息，颜色要轻。 */
function paintSpinner(): void {
  if (!stderrIsTTY) {return;}
  const frame = SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length] ?? '.';
  process.stderr.write(`\r${stderrStyle.teal(frame)} ${stderrStyle.slate(spinnerMessage)}`);
}

/** 若 spinner 在跑，立即重画一次（diag/writeError 写完后恢复驻留）。 */
function repaintSpinner(): void {if (spinnerTimer !== undefined) {paintSpinner();}}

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
