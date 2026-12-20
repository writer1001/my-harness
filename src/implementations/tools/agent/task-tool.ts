/**
 * task-tool.ts —— 把一个自包含的活委托给子代理
 *
 * 解决的是窗口问题而非能力问题：多站调研、多篇论文精读这类活，子过程要跑几十轮工具，
 * 那些页面全文一旦进了主窗口就再也出不去（折叠只能救旧轮，救不了正需要的轮）。子代理
 * 在自己的干净窗口里跑完，只有**最终结论**作为一条工具结果回到父层。这是发送期投影之外
 * 更强的一层省 token 手段：不是把旧结果压小，而是让中间过程根本不产生。
 *
 * 本工具只做委托与呈现，不认识子代理怎么造出来：装配层注入 {@link SubagentSpawner}，
 * 于是工具层不依赖 app 层（分层方向不破），测试可以直接塞一个假 spawner。
 *
 * 三道护栏（缺一都危险）：
 * - **深度**：装配层为子运行时装的是"没有 spawner 的 task 工具"，并且子工具表里 task 被摘掉。
 *   两道都在，所以 profile 配错也造不出孙代理——递归不会失控。
 * - **预算**：`max_turns` 与 `budget_ms` 由模型自报（有硬上限），到点以"预算耗尽"收场并
 *   **交回已得到的部分结论**——半途而废的调研里，已读到的事实通常仍然有用。
 * - **取消**：父运行信号（Ctrl+C、面板断连）叠加预算计时合成子信号，父一取消子即收。
 *
 * 账目：子代理烧的 token 并进父轮账（与上下文压缩的用量并入同源），回报行里的统计只是
 * 展示用，记账以 spawner 交回的 usage 为准。
 */
import { z } from 'zod';
import type { JSONSchema, TokenUsage, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { formatTokens } from '../../../utils/format.js';
import { parseToolArgs } from '../support/tool-args.js';
import { aborted } from '../../../utils/abort.js';

/** 一次子代理委托的请求与结果（装配层实现这个契约，工具层只消费它）。 */
export interface SubagentRequest {
  readonly prompt: string;
  readonly profile?: string;
  readonly parentSessionId: string;
  readonly maxTurns: number;
  readonly signal?: AbortSignal;
}

export interface SubagentOutcome {
  readonly sessionId: string;
  readonly profile: string;
  readonly text: string;
  readonly turns: number;
  readonly toolCallsCount: number;
  readonly finishReason: 'stop' | 'max_turns' | 'error' | 'cancelled' | 'budget' | 'unknown' | 'finalized_failed';
  readonly usage?: TokenUsage;
  readonly error?: string;
}

/** 装配层注入的委托通路。省略即本运行环境不支持子任务。 */
export interface SubagentSpawner {
  spawn(request: SubagentRequest): Promise<SubagentOutcome>;
}

/**
 * 子角色不得比父角色多出工具：委托不是提权通道。
 * 模型的 profile 参数不可信，装配层解析出子工具表后按父工具名集合核对，
 * 多出的工具直接报名字——既不静默降级，也不让提示词承担这道护栏。
 */
export function assertSubagentToolsAllowed(
  childTools: readonly string[],
  parentTools: readonly string[],
): void {
  const allowed = new Set(parentTools);
  const extra = childTools.filter((name) => !allowed.has(name));
  if (extra.length > 0) {
    throw new Error(`子角色工具越出父角色授权范围：${extra.join(', ')}（委托不能提权）`);
  }
}

/** 模型自报的轮次与挂钟预算的硬上限：再大的活也该拆成多次委托。 */
const MAX_TURNS = 20;
const MAX_BUDGET_MS = 600_000;

export const taskParameters = z.object({
  prompt: z.string().min(8).describe('交给子代理的完整任务说明。子代理看不到当前对话，'
    + '所以这里必须自包含：目标、已知线索（含具体 URL）、要交付什么、用什么语言'),
  profile: z.string().min(1).optional()
    .describe('子代理用的角色名（profiles/<名>.json）；省略则沿用当前角色'),
  max_turns: z.number().int().min(1).max(MAX_TURNS).default(8).optional()
    .describe(`子代理最多跑几轮（默认 8，上限 ${MAX_TURNS}）；到上限会带着已得结论返回`),
  budget_ms: z.number().int().min(5_000).max(MAX_BUDGET_MS).default(240_000).optional()
    .describe(`子任务挂钟预算（毫秒，默认 240000，上限 ${MAX_BUDGET_MS}）；耗尽即中止并交回部分结论`),
});

export type TaskToolArgs = z.infer<typeof taskParameters>;

export interface TaskToolOptions {
  readonly spawner?: SubagentSpawner;
}

export class TaskTool implements Tool {
  readonly name = 'task';
  // 每个 task 调用 spawn 一个独立子运行时（各自窗口、各自 trace、共享后端实例）；
  // 账本累加在 spawn 内同步完成（JS run-to-completion），故同轮多个委托可安全并行。
  readonly concurrency = 'parallel' as const;
  readonly description =
    '把一件**自包含**的活委托给子代理：它在自己的干净窗口里多轮查资料，只有最终结论回到你这里，'
    + '中间那几十轮页面全文不会占你的上下文。适合：多个站点/多篇文档并行精读后各自汇报、'
    + '一件需要反复试探的独立小任务、你只需结论不需要过程的重活。'
    + '不适合：需要你的当前上下文才能理解的追问、需要人工确认的决策点、跨任务共享中间结果的事。'
    + '关键约束——子代理看不到本对话，prompt 必须把目标、已知线索（含 URL）、交付格式写全。'
    + `一次委托有轮次与时间上限（默认 ${MAX_TURNS} 轮 / 4 分钟），到点会带着已得的部分结论返回。`;
  readonly parameters: JSONSchema = zodSchemaToToolParameters(taskParameters);
  /** 工具级挂钟截止：预算上限 + 中止与回喂余量（编排层只兜"子运行时杀不动"的极端）。 */
  readonly timeoutMs = MAX_BUDGET_MS + 90_000;

  private readonly spawner: SubagentSpawner | undefined;

  constructor(options: TaskToolOptions = {}) {
    this.spawner = options.spawner;
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(taskParameters, args);
    if (!parsed.ok) {return parsed;}
    const spawner = this.spawner;
    if (spawner === undefined) {
      // 子运行时装的是无 spawner 的实例（且工具表里已摘掉 task）——走到这里说明配置越界。
      return { ok: false, error: '本运行环境未启用子任务（子代理自身不能再派子代理）' };
    }

    const { prompt, profile, max_turns = 8, budget_ms = 240_000 } = parsed.data;
    // 预算计时叠加父信号：任一到期都让子运行以 cancelled 收场，区别只在谁先。
    const budget = AbortSignal.timeout(budget_ms);
    const signal = context.signal !== undefined ? AbortSignal.any([context.signal, budget]) : budget;

    let out: SubagentOutcome;
    try {
      out = await spawner.spawn({
        prompt,
        ...(profile !== undefined ? { profile } : {}),
        parentSessionId: context.sessionId,
        maxTurns: max_turns,
        signal,
      });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `子任务启动失败：${reason}` };
    }

    // 父运行被取消时信号已断：这不是子任务的失败，如实回喂并让循环收尾。
    if (aborted(context.signal)) {
      return { ok: false, error: '子任务已随本轮取消' };
    }

    const body = out.text.trim();
    if (out.finishReason === 'error') {
      return { ok: false, error: `子任务失败：${out.error ?? '未知原因'}（子会话 ${out.sessionId}，可读 traces/${out.sessionId}.jsonl 查因）` };
    }
    if (body === '') {
      return { ok: false, error: `子任务没有产出结论（${out.finishReason}，子会话 ${out.sessionId}）；换更小的任务或直接自己做` };
    }

    // 中止原因从结局推得出，不需额外字段：父信号已断时 execute 前面就返回了，
    // 能走到这里的 cancelled 必然是 TaskTool 自建的 budget_ms 到期——语义就是预算耗尽。
    const why = out.finishReason === 'max_turns'
      ? '已达轮次上限，下面是截至中止时的结论'
      : out.finishReason === 'budget'
        ? '工作预算耗尽，下面是已得到的部分结论'
        : out.finishReason === 'cancelled'
          ? '挂钟预算耗尽，下面是已得到的部分结论'
          : undefined;
    const head = why !== undefined ? `（${why}）\n\n` : '';
    const usage = out.usage;
    const stats = `子会话 ${out.sessionId} · 角色 ${out.profile} · ${out.turns} 轮 · ${out.toolCallsCount} 次工具`
      + (usage !== undefined ? ` · ↑${formatTokens(usage.promptTokens)} ↓${formatTokens(usage.completionTokens)}` : '');
    return { ok: true, data: `${head}${body}\n\n—— ${stats}` };
  }
}
