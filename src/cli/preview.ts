/**
 * preview.ts —— `dsh preview`：输出效果的离线目检台
 *
 * 解决的问题：改一点呈现样式就要跑一次真对话才能看效果——慢、烧额度、不可控。
 * preview 用合成数据把同一条呈现管线完整走一遍：欢迎横幅 → 流式正文（同一
 * AnswerRenderer 组件）+ stderr 过程播报（同一 TurnViewer，事件全部伪造）→
 * 总结行 → `dsh trace show` 的排版（同一 formatRecords）。样式改了这里必变，
 * 因为用的就是生产组件而非仿写。零网络、零模型调用、不需要 config。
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
 * 合成回答：专挑渲染边缘案例——中英混排表格、任务列表、嵌套、代码围栏、
 * 引用、行内代码、长 URL、截断标注行。改样式时最先坏的就是这些。
 */
const PREVIEW_MARKDOWN = `## 罗小黑战记 · 第 46 集调研（合成样例）

**结论先行**：最新一集为《学前篇》最终集，2026-12-04 12:00 B站独家上线，时长 12 分 26 秒。

### 基本信息
| 项目 | 内容 | 备注 |
|---|---|---|
| 集数 | TV 第 46 话 | 学前篇 41-46 共 6 集完结 |
| 上线 | 2026-12-04 周五 | B站 exclusive |
| 时长 | 12 分 26 秒 | 含片尾彩蛋 |

### 要点
1. 主线：无限买房，双方家长会面
   - 家具城采购、共进晚餐
   - 游泳、吃冰淇淋，"一家人"收束
2. 名场面：家电开箱（约 07:12）

> 来源：[B站更新公告](https://www.bilibili.com/bangumi/media/md28229672) · 发布于 2026-12-04

保存的笔记片段：

\`\`\`ts
const usage = { prompt: 247_583, completion: 2_033 } as const;
// 折叠后窗口按骨架线性增长
\`\`\`

[已截断，超出 12345 字符]

末段是一段用来观察换行与列宽的长文字：中英混排 mixed content with a very long unbreakable token https://example.com/very/long/path/segment/final 会顶到终端边界。`;

export async function runPreview(mode: 'stream' | 'block'): Promise<void> {
  writeAnswer(stdoutStyle.bold(`dsh preview —— 合成渲染目检（${mode === 'stream' ? '流式节奏' : '一次性输出'}；零网络零模型）`));
  writeAnswer('');
  renderWelcome({
    model: 'preview · 合成数据',
    preset: 'preview',
    tools: ['web-search', 'web-fetch', 'file-write', 'shell'],
  });

  // ① 实时形态：与 repl 完全同源的组件链（spinner→AgentEvent 播报→流式正文→总结行）。
  const renderer = createAnswerRenderer();
  const viewer = createTurnViewer(renderer.ensureBreak);
  viewer.note('以下事件与正文均为伪造，仅用于目检样式');
  startSpinner('处理中 …');

  viewer.onEvent({
    type: 'llm-done', turn: 1, ms: 820,
    usage: { promptTokens: 4213, completionTokens: 120, totalTokens: 4333 },
    toolCallCount: 3,
  });
  for (const tool of [
    { name: 'web-search', args: { query: '罗小黑战记 最新一集' }, ms: 930, ok: true, bytes: 3716 },
    { name: 'web-fetch', args: { url: 'https://wiki.biligame.com/luoxiaohei' }, ms: 1420, ok: true, bytes: 24643 },
    { name: 'web-fetch', args: { url: 'https://bad.example/page' }, ms: 210, ok: false, bytes: 0, error: 'HTTP 404 Not Found' },
  ] as const) {
    viewer.onEvent({ type: 'tool-start', turn: 1, name: tool.name, args: tool.args });
    if (mode === 'stream') {await sleep(Math.min(tool.ms, 260));}
    viewer.onEvent({
      type: 'tool-result', turn: 1, name: tool.name, ms: tool.ms,
      ok: tool.ok, bytes: tool.bytes, ...(tool.ok ? {} : { error: 'HTTP 404 Not Found' }),
    });
  }
  viewer.onEvent({
    type: 'llm-done', turn: 2, ms: 1610,
    usage: { promptTokens: 9941, completionTokens: 512, totalTokens: 10453 },
    toolCallCount: 0,
  });

  stopSpinner();
  if (mode === 'block') {
    // prompt 形态：一次性渲染整段。
    renderer.onText(PREVIEW_MARKDOWN);
    renderer.finish();
  } else {
    for (let i = 0; i < PREVIEW_MARKDOWN.length; i += CHUNK_CHARS) {
      renderer.onText(PREVIEW_MARKDOWN.slice(i, i + CHUNK_CHARS));
      await sleep(CHUNK_DELAY_MS);
    }
    renderer.finish();
  }
  const result: AgentRunResult = {
    text: PREVIEW_MARKDOWN, turns: 2, finishReason: 'stop', toolCallsCount: 3,
    usage: { promptTokens: 14154, completionTokens: 632, totalTokens: 14786 },
  };
  viewer.finish(result, mode === 'stream' ? 7480 : 3120);

  // ② trace show 形态：同一 formatRecords，喂合成 run 记录。
  writeAnswer('');
  writeAnswer(stdoutStyle.bold('—— 以下为 `dsh trace <id>` 的排版效果（合成记录）——'));
  writeAnswer('');
  const records: TraceRecord[] = [
    { type: 'meta', sessionId: 'preview', title: '罗小黑战记最新一集', at: new Date().toISOString(), origin: 'auto' },
    {
      type: 'run', sessionId: 'preview', profileName: 'spider',
      startedAt: new Date(Date.now() - 7_480_000).toISOString(), endedAt: new Date().toISOString(),
      input: '请搜索《罗小黑战记》最新一集的内容是什么。', turns: 2, finishReason: 'stop', toolCallsCount: 3,
      ...(result.usage !== undefined ? { usage: result.usage } : {}),
      messages: [
        createMessage({ role: 'user', content: '请搜索《罗小黑战记》最新一集的内容是什么。' }),
        createMessage({ role: 'assistant', content: PREVIEW_MARKDOWN }),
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
