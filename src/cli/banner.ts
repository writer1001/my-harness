/**
 * banner.ts —— 交互模式欢迎框
 *
 * 作用：进交互前画一个左右两栏的欢迎框：左栏裸 logo、右栏信息（带框）。
 * 左栏 LOGO 是最上方的可替换占位，放你自行设计的字符画即可。
 */
import { stdoutStyle, writeAnswer } from '../utils/logger.js';
import { displayWidth, padDisplay } from '../utils/display.js';

/** 欢迎框要展示的摘要。 */
export interface WelcomeInfo {
  readonly model: string;
  readonly preset: string;
  readonly tools: readonly string[];
}

/**
 * 左栏 logo：可整体替换成你设计的字符画。
 * 每行按显示宽度对齐（中英文、宽字符都安全）。
 */
const LOGO: readonly string[] = [
  ' ███████     ██████   ██    ██',
  ' ██   ███   ██    ██  ██    ██',
  ' ██     ██   ███      ████████',
  ' ██     ██      ███   ██    ██',
  ' ██   ███   ██    ██  ██    ██',
  ' ██████      ██████   ██    ██',
];

/** 渲染欢迎框到 stdout。 */
export function renderWelcome(info: WelcomeInfo): void {
  // 右栏：信息（放进框里）
  const infoLines: readonly string[] = [
    `模型   ${info.model}`,
    `预设   ${info.preset}`,
    '',
    '输入你想问的，即刻开始对话',
    `${stdoutStyle.bold('/help')} 帮助 · ${stdoutStyle.bold('/exit')} 退出`,
  ];
  const infoWidth = infoLines.reduce((max, line) => Math.max(max, displayWidth(line)), 0);
  const infoBar = '─'.repeat(infoWidth + 2);
  const boxedInfo: readonly string[] = [
    `╭${infoBar}╮`,
    ...infoLines.map((line) => `│ ${padDisplay(line, infoWidth)} │`),
    `╰${infoBar}╯`,
  ];

  // 左栏 logo 与右栏并排，顶部对齐。
  const logoWidth = LOGO.reduce((max, line) => Math.max(max, displayWidth(line)), 0);
  const gap = 4;
  const rows = Math.max(LOGO.length, boxedInfo.length);
  for (let index = 0; index < rows; index += 1) {
    const left = LOGO[index] ?? '';
    const right = boxedInfo[index] ?? '';
    writeAnswer(`${padDisplay(left, logoWidth)}${' '.repeat(gap)}${right}`);
  }
}
