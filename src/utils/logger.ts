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

/** 生成一个固定的"按需着色"函数：enabled=false 时原样返回，插入前还原样输出。 */
function makeStyle(enabled: boolean, open: string, close: string): (text: string) => string {
  return (text: string): string => (enabled ? `${open}${text}${close}` : text);
}

/** 正文样式（bold/dim/下划线 + 常用色）。 */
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
  process.stderr.write(`${stderrStyle.yellow(`[${scope}] ${message}`)}\n`);
  repaintSpinner();
}

/** 错误（stderr，套红色），其余同 diag。 */
export function writeError(message: string): void {
  clearSpinnerLine();
  process.stderr.write(`${stderrStyle.red(message)}\n`);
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

/** 画一帧：`\r` 回行首、写帧符号 + 消息，下一帧覆盖上一帧形成动画。 */
function paintSpinner(): void {
  if (!stderrIsTTY) {return;}
  const frame = SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length] ?? '.';
  process.stderr.write(`\r${frame} ${spinnerMessage}`);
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
