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
 * 列宽 = 本分区最长标签长度 + 2。标签虽加粗，但列宽按不含 ANSI 的纯文本算：
 * ANSI 序列占 length 却不占显示宽度，若对加粗后的串 padEnd 会破坏对齐。
 */
function renderSection(title: string, rows: readonly HelpRow[]): string[] {
  const labelWidth = rows.reduce((max, row) => Math.max(max, displayWidth(row.label)), 0) + 2;
  const lines: string[] = ['', stdoutStyle.teal(stdoutStyle.underline(stdoutStyle.bold(title)))];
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
      { label: 'dsh --baseurl <地址> --key <凭据> prompt "<题目>"', description: '评测形态（Harness Bench）：无人值守跑一题，stdout 只出 <hb_result> 结果块' },
      { label: 'dsh trace', description: '列出全部 Agent trace 记录' },
      { label: 'dsh trace <标题|id|文件>', description: '查看某次会话的 trace 记录' },
      { label: 'dsh trace review <标题|id|文件>', description: '上下文体检：token 用量、工具结果占比、重复占比、缓存命中率' },
      { label: 'dsh cache stat', description: '查看响应缓存条目数与体积（需 config）' },
      { label: 'dsh preview', description: '离线目检输出效果（合成数据，零网络零模型）' },
      { label: 'dsh panel', description: '打开本地工作面板（工作台/会话/产物/缓存/能力/治理/帮助）' },
      { label: 'dsh prune', description: '批量清理超期会话记录（预览；--apply 执行）' },
      { label: 'dsh doctor', description: '适配器自检：出口/后端/依赖/账实，只读不烧额度' },
    ]),
    ...renderSection('Commands', [
      { label: 'dsh', description: '进入交互式聊天，连续多轮对话' },
      { label: 'dsh prompt <text>', description: '执行一次任务，输出答案后退出' },
      { label: 'dsh --baseurl … --key … prompt …', description: '评测契约形态：见 src/bench/README.md（独立临时目录启动，落盘 hb-trace.jsonl 与产物后交卷）' },
      { label: 'dsh continue <id> [--inject <文本>]', description: '恢复会话，可先补充上下文而不调用模型；交互内用 /inject' },
      { label: 'dsh trace', description: '列出 trace（新会话默认名 session_N，首轮后 AI 自动改题）' },
      { label: 'dsh trace <标题|id|文件>', description: '查看某次会话的 trace 记录' },
      { label: 'dsh trace review <目标>', description: '离线上下文体检（token / 工具结果占比 / 重复占比 / 缓存命中 / 续跑读放大）' },
      { label: 'dsh trace rename <目标> <新标题>', description: '给会话命名（追加 meta；手改名优先于 AI 名）' },
      { label: 'dsh trace remove <目标> …', description: '删除会话记录与 todo 侧车（不碰 output/ 产物；多目标空格分隔）' },
      { label: 'dsh cache stat', description: '响应缓存条目数/体积/目录（需 config）' },
      { label: 'dsh cache clear', description: '清空响应缓存目录下的全部条目（需 config）' },
      { label: 'dsh prune [--keep-days N] [--apply] [--orphans]', description: '批量治理：清超期会话与无主清单（缺省预览，--apply 才删；永不碰 output/ 产物）；--orphans 改做产物账实核对' },
      { label: 'dsh doctor', description: '适配器自检：配置、代理是否真在线、模型清单与在用模型名、缓存与账实、外部依赖版本' },
      { label: 'dsh preview [block]', description: '渲染管线目检：缺省模拟流式节奏；block 一次性输出（即 `dsh prompt` 形态）' },
      { label: 'dsh panel [--port N]', description: '本地工作面板（http://127.0.0.1:10101 起，Ctrl+C 停）：工作台/会话时间线/网页跑任务/产物/缓存/能力/治理/帮助/设置（需 config）' },
    ]),
    ...renderSection('Arguments', [
      { label: '<text>', description: '单次任务的完整任务内容；命令为 prompt 时必填' },
      { label: '<目标>', description: '会话定位：文件路径 > 会话 ID > 标题（同名歧义拒绝并列候选）' },
      { label: '<新标题>', description: 'rename 用；含空格请引号成一段，显示宽不超 40 列' },
    ]),
    ...renderSection('Options', [
      { label: '-h, --help', description: '显示本帮助并退出' },
      { label: '--config <path>', description: '指定用户配置文件（JSON）；缺省依次读工作目录、项目根的 config.json' },
      { label: '--baseurl <地址>', description: '评测形态：平台模型服务地址（/chat/completions 挂在其下）；与 --key 成对才生效' },
      { label: '--key <凭据>', description: '评测形态：临时凭据；不会出现在输出/日志/轨迹中' },
      { label: '--profile <name>', description: '指定角色预设文件，会覆盖配置文件中的 profile' },
      { label: '--outputdir <dir>', description: '指定 trace 落盘目录，会覆盖配置文件中的 traceDir' },
      { label: '--port <N>', description: '面板监听端口（缺省 10101，仅绑 127.0.0.1）' },
      { label: '--keep-days <N>', description: 'prune 的超期阈值天数（缺省 30；0=全清）' },
      { label: '--apply', description: 'prune 从预览切到真删除' },
      { label: '--orphans', description: 'prune 切到产物账实核对模式（清未入账文件）' },
    ]),
  ];
  for (const line of lines) {
    writeAnswer(line);
  }
}
