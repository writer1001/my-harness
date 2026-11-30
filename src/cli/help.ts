/**
 * help.ts —— `dsh --help` 的渲染
 *
 * 作用：按 Codex 风格输出 Usage / Commands / Arguments / Options 四分区。
 * 标签列左对齐、说明列对齐；标题加粗加下划线、命令/选项加粗。
 */
import { stdoutStyle, writeAnswer } from '../utils/logger.js';
import { displayWidth } from '../utils/display.js';

/** 帮助表的一行：左列标签 + 右列说明。 */
interface HelpRow {
  readonly label: string;
  readonly description: string;
}

/**
 * 渲染一个分区。
 * 列宽 = 本分区最长标签长度 + 2。标签虽加粗，但列宽按「未加粗纯文本」算：
 * ANSI 序列占 length 却不占显示宽度，若对加粗后的串 padEnd 会破坏对齐。
 */
function renderSection(title: string, rows: readonly HelpRow[]): string[] {
  const labelWidth = rows.reduce((max, row) => Math.max(max, displayWidth(row.label)), 0) + 2;
  const lines: string[] = ['', stdoutStyle.underline(stdoutStyle.bold(title))];
  for (const row of rows) {
    const padding = ' '.repeat(labelWidth - displayWidth(row.label));
    lines.push(`${stdoutStyle.bold(row.label)}${padding}${row.description}`);
  }
  return lines;
}

/** 渲染完整帮助并写 stdout。 */
export function renderHelp(): void {
  const lines: string[] = [
    'dsh — 本地 Agent 命令行',
    ...renderSection('Usage', [
      { label: 'dsh', description: '进入交互式聊天，连续多轮对话' },
      { label: 'dsh prompt "任务内容"', description: '执行一次任务，输出答案后退出' },
      { label: 'dsh prompt "任务内容" > report.md', description: '将最终答案保存到文件；进度与错误写入 stderr' },
      { label: 'dsh trace', description: '列出全部 Agent trace 记录' },
      { label: 'dsh trace <id|文件>', description: '查看某次会话的 trace 记录' },
    ]),
    ...renderSection('Commands', [
      { label: 'dsh', description: '进入交互式聊天，连续多轮对话' },
      { label: 'dsh prompt <text>', description: '执行一次任务，输出答案后退出' },
      { label: 'dsh trace', description: '列出全部 Agent trace 记录' },
      { label: 'dsh trace <id|文件>', description: '查看某次会话的 trace 记录' },
    ]),
    ...renderSection('Arguments', [
      { label: '<text>', description: '单次任务的完整任务内容；命令为 prompt 时必填' },
      { label: 'dsh trace <id|文件>', description: '查看某次会话的 trace 记录' },
      { label: 'dsh continue <id>', description: '从 trace 恢复到某次会话继续对话' },
    ]),
    ...renderSection('Options', [
      { label: '-h, --help', description: '显示本帮助并退出' },
      { label: '--config <path>', description: '指定用户配置文件（JSON）；缺省读取工作目录的 config.json' },
      { label: '--profile <name>', description: '指定角色预设文件，会覆盖配置文件中的 profile' },
      { label: '--outputdir <dir>', description: '指定 trace 落盘目录，会覆盖配置文件中的 traceDir' },
    ]),
  ];
  for (const line of lines) {
    writeAnswer(line);
  }
}
