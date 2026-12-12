/**
 * preview.ts —— `dsh preview`：输出效果的离线目检台
 *
 * 解决的问题：改一点呈现样式就要跑一次真对话才能看效果——慢、烧额度、不可控。
 * preview 用合成数据把同一条呈现管线完整走一遍：欢迎横幅 → 流式正文（同一
 * AnswerRenderer 组件）+ stderr 过程播报（同一 TurnViewer，事件全部伪造）→
 * 总结行 → `dsh trace show` 的排版（同一 formatRecords）。样式改了这里必变，
 * 因为用的就是生产组件而非仿写。零网络、零模型调用、不需要 config。
 *
 * 样例的选取标准是**边际成对**：每个格式化闸门都造一条刚好在线内的数据和一条越线的数据
 * （B/KB/MB 档位、ms 与秒、token 的千位、错误文案的 90 字截断、参数摘要的 30/40 字截断、
 * 截断标注行的贴边），否则样式改动只能靠运气被发现。数据本身一律中性：不取真实站点、
 * 作品或人名，避免目检台的样例被当成事实来源引用。
 *
 * 已知局限：logger/markdown 按 isTTY 降级——管道/重定向里只剩纯文本，
 * 它是人眼工具，不进断言测试集（与"手工 e2e 不进测试集"的既定哲学一致）。
 */
import { createAnswerRenderer } from './answer.js';
import { renderWelcome } from './banner.js';
import { formatRecords } from './trace.js';
import { createTurnViewer } from './turn-view.js';
import { createMessage } from '../implementations/session/index.js';
import type { AgentRunResult } from '../core/agent-loop/index.js';
import type { TraceRecord } from '../trace/recorder.js';
import { sleep } from '../utils/sleep.js';
import { startSpinner, stopSpinner, stdoutStyle, writeAnswer } from '../utils/logger.js';

/** 打字机节奏：每块字符数与间隔（毫秒）。`dsh preview block` 跳过节奏一次全出。 */
const CHUNK_CHARS = 48;
const CHUNK_DELAY_MS = 16;

/**
 * 合成回答：专挑渲染边缘案例——中英混排表格、任务列表、嵌套、代码围栏、引用、行内代码、
 * 长 URL、截断标注行的贴边与越边。改样式时最先坏的就是这些。
 */
const PREVIEW_MARKDOWN = `## 合成调研 · 示例主题（数据全为虚构）

**结论先行**：三个来源的口径一致，指标 A 为 42，指标 B 为 12 分 26 秒。差异出现在来源二的
采样窗口，已在下表标注。

### 基本信息
| 项目 | 内容 | 备注 |
|---|---|---|
| 来源一 | example.test 首页 | 贴边样例：本行长度刚好不需要折行 |
| 来源二 | 匿名接口返回 | 这一格刻意写得长一些，用来看表格列在中文与半角混排时的对齐与折行表现 |
| 时长 | 12 分 26 秒 | 含片尾 |

### 要点
1. 主线：口径比对
   - 子项一：数值一致
   - 子项二：含 \`内联代码\` 与 "引号" 的嵌套
2. 名场面：边界值（约 07:12）
   3. 缩进不规则的续行（观察列表编号是否被重置）

> 引用块：来源见 [示例站点](https://example.test/reports/very/long/path/segment/that/keeps/going/and/forces/a/wrap) · 发布于 2026-01-01

保存的笔记片段：

\`\`\`ts
// 代码围栏内的长行不该把整张表挤变形
const usage = { prompt: 247_583, completion: 2_033, total: 249_616 } as const;
\`\`\`

[已截断，超出 12345 字符]

[已截断，超出 1234567890 字符]

末段是一段用来观察换行与列宽的长文字：中英混排 mixed content with a very long unbreakable token https://example.test/very/long/path/segment/final 会顶到终端边界。`;

/** 过程播报的合成事件：每个工具的参数摘要走一条，覆盖各分支与两处截断闸门。 */
const TOOL_ROWS = [
  { name: 'web-search', args: { query: '示例主题 口径 比对' }, ms: 930, ok: true, bytes: 512 },
  { name: 'web-fetch', args: { url: 'https://example.test/reports/alpha' }, ms: 1_420, ok: true, bytes: 20_480 },
  { name: 'site-crawl', args: { url: 'https://example.test', mode: 'links' }, ms: 2_400, ok: true, bytes: 2_464_300 },
  { name: 'web-fetch', args: { url: 'https://missing.test/page' }, ms: 210, ok: false, bytes: 0, error: 'HTTP 404 Not Found' },
  { name: 'shell', args: { command: 'python3 - <<PY\nprint("这一行的后半段会被四十个字符的摘要闸门截掉，用来目检省略号位置")\nPY' }, ms: 41, ok: true, bytes: 1_048_576 },
  { name: 'file-write', args: { filename: 'output/text/合成调研报告.md' }, ms: 8, ok: true, bytes: 4_096 },
  { name: 'todo-write', args: { todos: [{ content: 'a' }, { content: 'b' }, { content: 'c' }] }, ms: 0, ok: true, bytes: 0 },
  { name: 'bilibili', args: { target: 'https://example.test/video', kind: 'posts', page_size: 20 }, ms: 320, ok: true, bytes: 12_345 },
  { name: 'unknown-ish', args: { only_number: 7 }, ms: 15, ok: true, bytes: 2 },
  { name: 'file-read', args: { filename: 'a'.repeat(60) }, ms: 60, ok: true, bytes: 987 },
] as const;

/** 超长错误文案：目检 90 字的截断闸门（贴边与越边各一条）。 */
const LONG_ERROR = '网络请求失败：目标站点在 5 秒内未返回响应体，已按挂钟截止放弃该次调用；若该动作有副作用，请先核对当前状态再决定是否重发，避免重复写入同一个产物目录。';

export async function runPreview(mode: 'stream' | 'block'): Promise<void> {
  writeAnswer(stdoutStyle.bold(`dsh preview —— 合成渲染目检（${mode === 'stream' ? '流式节奏' : '一次性输出'}；零网络零模型，数据全为虚构）`));
  writeAnswer('');
  renderWelcome({
    model: 'preview · 合成数据',
    preset: 'preview',
    tools: ['web-search', 'web-fetch', 'file-write', 'shell', 'task'],
  });

  // ① 实时形态：与 repl 完全同源的组件链（spinner→AgentEvent 播报→流式正文→总结行）。
  const renderer = createAnswerRenderer();
  const viewer = createTurnViewer(renderer.ensureBreak);
  viewer.note('以下事件与正文均为伪造，仅用于目检样式');
  startSpinner('处理中 …');

  // 轮首行：token 走 <1000（不进千位档）与 ms <1000（不进秒档）两条贴边数据。
  viewer.onEvent({
    type: 'llm-done', turn: 1, ms: 820,
    usage: { promptTokens: 940, completionTokens: 1_001, totalTokens: 1_941 },
    toolCallCount: TOOL_ROWS.length,
  });
  for (const tool of TOOL_ROWS) {
    viewer.onEvent({ type: 'tool-start', turn: 1, name: tool.name, args: tool.args });
    if (mode === 'stream') {await sleep(Math.min(tool.ms, 120));}
    viewer.onEvent({
      type: 'tool-result', turn: 1, name: tool.name, ms: tool.ms,
      ok: tool.ok, bytes: tool.bytes, ...(tool.ok ? {} : { error: tool.error ?? '未知失败' }),
    });
  }
  // 第二条轮首行：token 进千位档（1.2k），并演示"本轮无用量"的缺席形态。
  viewer.onEvent({ type: 'llm-done', turn: 2, ms: 1_610, toolCallCount: 0 });
  viewer.onEvent({
    type: 'llm-done', turn: 3, ms: 12_480,
    usage: { promptTokens: 9_941_000, completionTokens: 12_345, totalTokens: 9_953_345 },
    toolCallCount: 0,
  });

  stopSpinner();
  if (mode === 'block') {
    // prompt 形态：一次性渲染整段。
    renderer.onText(PREVIEW_MARKDOWN);
    renderer.finish();
  } else {
    for (let i = 0; i < PREVIEW_MARKDOWN.length; i += CHUNK_CHARS) {
      renderer.onText(PREVIEW_MARKDOWN.slice(i, CHUNK_CHARS + i));
      await sleep(CHUNK_DELAY_MS);
    }
    renderer.finish();
  }
  const result: AgentRunResult = {
    text: PREVIEW_MARKDOWN, turns: 3, finishReason: 'stop', toolCallsCount: TOOL_ROWS.length,
    usage: { promptTokens: 14_154, completionTokens: 632, totalTokens: 14_786 },
  };
  viewer.finish(result, mode === 'stream' ? 7_480 : 3_120);

  // ② 四种收场的总结行：收敛/轮次上限/取消/失败（含 90 字截断闸门）。
  writeAnswer('');
  writeAnswer(stdoutStyle.bold('—— 四种收场的总结行 ——'));
  viewer.finish({ text: 'ok', turns: 12, finishReason: 'max_turns', toolCallsCount: 40, usage: { promptTokens: 247_583, completionTokens: 2_033, totalTokens: 249_616 } }, 512_340);
  viewer.finish({ text: '', turns: 4, finishReason: 'cancelled', error: '已取消', toolCallsCount: 6 }, 88_400);
  viewer.finish({ text: '', turns: 1, finishReason: 'error', error: LONG_ERROR, toolCallsCount: 0 }, 30_004);
  viewer.finish({ text: '', turns: 1, finishReason: 'error', error: LONG_ERROR.slice(0, 88), toolCallsCount: 0 }, 999);

  // ③ trace show 形态：同一 formatRecords，喂四条合成 run 记录。
  writeAnswer('');
  writeAnswer(stdoutStyle.bold('—— 以下为 `dsh trace <id>` 的排版效果（合成记录）——'));
  writeAnswer('');
  const at = (offsetMs: number): string => new Date(Date.now() - offsetMs).toISOString();
  const records: TraceRecord[] = [
    {
      type: 'run', sessionId: 'preview', profileName: 'example',
      startedAt: at(7_480_000), endedAt: at(7_470_000),
      input: '请比对示例主题在三个来源里的口径。', turns: 3, finishReason: 'stop', toolCallsCount: TOOL_ROWS.length,
      ...(result.usage !== undefined ? { usage: result.usage } : {}),
      messages: [
        createMessage({ role: 'user', content: '请比对示例主题在三个来源里的口径。' }),
        createMessage({ role: 'assistant', content: PREVIEW_MARKDOWN }),
      ],
    },
    {
      type: 'run', sessionId: 'preview', profileName: 'example',
      startedAt: at(600_000), endedAt: at(590_000),
      input: '无用量与未收敛的记录（观察缺省行的排版）。', turns: 12, finishReason: 'max_turns', toolCallsCount: 3,
      error: LONG_ERROR,
      messages: [createMessage({ role: 'user', content: '无用量与未收敛的记录（观察缺省行的排版）。' })],
    },
    {
      type: 'run', sessionId: 'preview', profileName: 'example',
      startedAt: at(300_000), endedAt: at(290_000),
      input: '空回复但有用量（收敛前被取消）。', turns: 1, finishReason: 'cancelled', toolCallsCount: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      messages: [
        createMessage({ role: 'user', content: '空回复但有用量（收敛前被取消）。' }),
        createMessage({ role: 'assistant', content: '' }),
      ],
    },
  ];
  writeAnswer(formatRecords(records));
  writeAnswer('');
  if (process.stdout.isTTY !== true) {
    writeAnswer('（当前非 TTY：颜色与 Markdown 渲染已自动降级为纯文本——这本身也是被展示的行为。）');
  } else {
    writeAnswer('（提示：`dsh preview | cat` 可对比非 TTY 的降级形态。）');
  }
}
