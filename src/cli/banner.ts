/**
 * banner.ts —— 交互模式欢迎框
 *
 * 作用：进交互前画一个左右两栏的欢迎框：左栏裸 logo、右栏信息（带框）。
 * 左栏 LOGO 是最上方的可替换占位，放你自行设计的字符画即可。
 */
import { stdoutStyle, writeAnswer } from '../utils/logger.js';
import { displayWidth, padDisplay } from '../utils/display.js';

/** 欢迎框要展示的会话摘要。 */
export interface WelcomeInfo {
  /** 当前对话使用的模型名。 */
  readonly model: string;
  /** 当前载入的预设名。 */
  readonly preset: string;
  /** 本轮已挂载的工具名；欢迎框只展示数量，不逐条列出。 */
  readonly tools: readonly string[];
}

/** 左栏字符画，可整体替换。各行按显示宽度对齐，宽字符占两列。 */
const LOGO: readonly string[] = [
  ' ███████     ██████   ██    ██',
  ' ██   ███   ██    ██  ██    ██',
  ' ██     ██   ███      ████████',
  ' ██     ██      ███   ██    ██',
  ' ██   ███   ██    ██  ██    ██',
  ' ██████      ██████   ██    ██',
];

/** 把欢迎框写到 stdout，配色取自 logger 的调色板。 */
export function renderWelcome(info: WelcomeInfo): void {
  const infoLines: readonly string[] = [
    `模型   ${info.model}`,
    `预设   ${info.preset}`,
    `工具   ${info.tools.length} 个`,
    '',
    '输入你想问的，即刻开始对话',
    `${stdoutStyle.bold('/help')} 帮助 · ${stdoutStyle.bold('/exit')} 退出`,
  ];
  const infoWidth = infoLines.reduce((max, line) => Math.max(max, displayWidth(line)), 0);
  const infoBar = '─'.repeat(infoWidth + 2);
  const boxedInfo: readonly string[] = [
    stdoutStyle.slate(`╭${infoBar}╮`),
    ...infoLines.map((line) => `${stdoutStyle.slate('│')} ${padDisplay(line, infoWidth)} ${stdoutStyle.slate('│')}`),
    stdoutStyle.slate(`╰${infoBar}╯`),
  ];

  // 两栏顶部对齐；logo 是画面中唯一的强调色块。
  const logoWidth = LOGO.reduce((max, line) => Math.max(max, displayWidth(line)), 0);
  const gap = 4;
  const rows = Math.max(LOGO.length, boxedInfo.length);
  for (let index = 0; index < rows; index += 1) {
    const left = stdoutStyle.teal(LOGO[index] ?? '');
    const right = boxedInfo[index] ?? '';
    writeAnswer(`${padDisplay(left, logoWidth)}${' '.repeat(gap)}${right}`);
  }
}
