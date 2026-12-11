/**
 * agent-loop.ts —— 循环编排：思考、行动、观察
 *
 * 一次运行把用户输入驱动到模型给出不含工具调用的最终回答为止。它只认三个注入
 * 契约：模型能对话、窗口能追加、工具能执行；对面是哪家后端、装了哪些工具由装配层
 * 决定。上下文压缩发生在循环开始之前，也不归这里。
 *
 * 本层一行流都不写。每轮每工具的结构化事实——耗时、token、参数、结果体量、成败
 * ——经 onEvent 回调交给呈现适配器，终端与网页面板因此共用同一个循环。
 *
 * 时间治理也在本层，两处强制点都在循环手里：
 * - **单次调用挂钟截止**：工具执行被 race 上 deadline（工具自带的 timeoutMs 优先，
 *   其次装配注入的全局值，0/省略=不限）。不配合的工具也必须把循环还回来——race 赢
 *   即回喂超时错误，迟到的执行结果直接丢弃（其副作用无法追回，这是"留痕"档的代价，
 *   工具侧能接 signal 就该接）。运行级硬顶 toolTimeoutCapMs 存在时连"自声明豁免"也封顶
 *   （限时环境里一个长任务的豁免就是吞金兽，见 bench）；截止取 min 后仍由本层 race，
 *   超时文案只含工具名与配置常量，确定性纪律不变。
 * - **运行级取消**：每次 run/runStream 收一个外部 AbortSignal（CLI 的 Ctrl+C、面板
 *   的请求断开、将来父任务对子任务），循环在轮首、模型调用、工具执行三处响应；取消
 *   收尾走 finishReason='cancelled'。
 * 两者的历史善后是同一条纪律：一旦助手的调用已进窗口，对应 tool 消息必须补上才能
 * 收场（wire 合法性），文案只含工具名与配置常量——不含时钟与随机量，与折叠投影共用
 * 同一条确定性纪律，continue 重放字节一致。已发生的 token 用量照旧并入本轮。
 */
import type {
  ChatOptions, ChatResponse, LLMProvider, Message, MessageContent, Tool, ToolCall, ToolCallArguments, TokenUsage,
} from '../../types/index.js';
import type { Session } from '../../implementations/session/index.js';
import { createAssistantMessage, createToolMessage, createUserMessage, extractText } from './messages.js';
import { projectForModel } from './fold.js';
import { parseToolArguments } from '../../utils/arguments.js';
import { addUsage } from '../../utils/usage.js';

export interface ModelDefaults {
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
}

/**
 * 运行过程事件（判别联合，供呈现层渲染；字段是事实而非文案）：
 * llm-done 一轮模型回复就绪；tool-start 即将执行（呈现层借此记时并取参数摘要）；
 * tool-result 执行完毕（含耗时、成败、内容体量）。
 */
export type AgentEvent =
  | { readonly type: 'llm-done'; readonly turn: number; readonly ms: number; readonly usage?: TokenUsage; readonly toolCallCount: number }
  | { readonly type: 'tool-start'; readonly turn: number; readonly name: string; readonly args: ToolCallArguments }
  | { readonly type: 'tool-result'; readonly turn: number; readonly name: string; readonly ms: number; readonly ok: boolean; readonly bytes: number; readonly error?: string };

export type AgentEventHandler = (event: AgentEvent) => void;

export interface AgentLoopOptions {
  readonly llm: LLMProvider;
  readonly session: Session;
  readonly tools?: readonly Tool[];
  readonly maxTurns: number;             // 必填：由装配层从 config.defaults 传入
  readonly modelDefaults?: ModelDefaults;
  /** 折叠投影：保留全文的最近工具轮数（<=0 关闭）。只影响发送，不改 Session/Trace。 */
  readonly freshTurns?: number;
  /** 全局单次工具调用截止（毫秒）；工具自带 timeoutMs 优先。0/省略 = 不限。 */
  readonly toolTimeoutMs?: number;
  /**
   * 运行级硬顶（毫秒）：存在时把"有效截止"封顶到 min(声明值, 本值)——连工具自声明的
   * 豁免也管。有界场景（评测单题预算）必需：长任务工具声明的十几分钟豁免在无限预算
   * 下是特性，在十分钟一题的预算下就是吞金兽。0/省略 = 不设顶。
   */
  readonly toolTimeoutCapMs?: number;
  /** Monotonic work time left; zero prevents starting another model or tool call. */
  readonly remainingWorkMs?: () => number;
}

export type AgentFinishReason = 'stop' | 'max_turns' | 'error' | 'cancelled';

export interface AgentRunResult {
  readonly text: string;
  readonly turns: number;
  readonly finishReason: AgentFinishReason;
  readonly error?: string;
  readonly usage?: TokenUsage;
  readonly toolCallsCount: number;
  /** 末次发送时被折叠的工具调用 id（"模型所见"水位，落 trace 供审计/跨进程验证）。 */
  readonly folded?: readonly string[];
}

/** 工具调用的四档结局：正常返回 / 抛异常（视为 bug 但仍回喂）/ 挂钟截止 / 外部取消。后三档文案是常量拼名，确定性同 stub。 */
type CallOutcome =
  | { readonly kind: 'done'; readonly result: Awaited<ReturnType<Tool['execute']>> }
  | { readonly kind: 'thrown'; readonly reason: string }
  | { readonly kind: 'timeout'; readonly timeoutMs: number }
  | { readonly kind: 'cancelled' };

export class AgentLoop {
  private readonly llm: LLMProvider;
  private readonly session: Session;
  private readonly tools: readonly Tool[];
  private readonly defaultMaxTurns: number;
  private readonly modelDefaults: ModelDefaults;
  private readonly freshTurns: number;
  private readonly toolTimeoutMs: number;
  private readonly toolTimeoutCapMs: number;
  private readonly remainingWorkMs: (() => number) | undefined;

  constructor(options: AgentLoopOptions) {
    this.llm = options.llm;
    this.session = options.session;
    this.tools = options.tools ?? [];
    this.defaultMaxTurns = options.maxTurns;
    this.modelDefaults = options.modelDefaults ?? {};
    this.freshTurns = options.freshTurns ?? 0;
    this.toolTimeoutMs = options.toolTimeoutMs ?? 0;
    this.toolTimeoutCapMs = options.toolTimeoutCapMs ?? 0;
    this.remainingWorkMs = options.remainingWorkMs;
  }

  async run(
    userInput: string | MessageContent,
    maxTurns: number = this.defaultMaxTurns,
    onEvent?: AgentEventHandler,
    signal?: AbortSignal,
  ): Promise<AgentRunResult> {
    this.session.append(createUserMessage(userInput));
    let text = '';
    let usageTotal: TokenUsage | undefined;
    let toolCallsCount = 0;
    let lastFoldedIds: readonly string[] = [];

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      if (isCancelled(signal) || (this.remainingWorkMs?.() ?? Infinity) <= 0) {
        return this.finishCancelled(turn, usageTotal, toolCallsCount, lastFoldedIds);
      }
      const llmStart = Date.now();
      let response: ChatResponse;
      // 发送前投影：旧工具结果折叠为 stub；id 清单持续覆盖，留下的即末次发送所见。
      const plan = projectForModel(this.session.getHistory(), this.freshTurns);
      lastFoldedIds = plan.foldedIds;

      try {
        response = await this.llm.chat(plan.messages, this.chatOptions(signal));
      } catch (error: unknown) {
        if (isCancelled(signal)) {
          return this.finishCancelled(turn, usageTotal, toolCallsCount, lastFoldedIds);
        }
        return {
          text: '', turns: turn, finishReason: 'error',
          error: error instanceof Error ? error.message : String(error),
          toolCallsCount,
          ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
          ...(lastFoldedIds.length > 0 ? { folded: lastFoldedIds } : {}),
        };
      }
      const turnUsage = response.usage;
      if (turnUsage !== undefined) {usageTotal = addUsage(usageTotal, turnUsage);}

      const assistantMessage = response.message;
      this.session.append(assistantMessage);
      text = extractText(assistantMessage);

      const toolCalls = assistantMessage.toolCalls ?? [];
      onEvent?.({
        type: 'llm-done', turn, ms: Date.now() - llmStart,
        ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
        toolCallCount: toolCalls.length,
      });

      if (toolCalls.length === 0) {
        if (response.finishReason === 'length' && text.length === 0) {
          throw new Error('Model output truncated by length limit');
        }
        return {
          text, turns: turn, finishReason: 'stop',
          toolCallsCount,
          ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
          ...(lastFoldedIds.length > 0 ? { folded: lastFoldedIds } : {}),
        };
      }

      for (let i = 0; i < toolCalls.length; i += 1) {
        const call = toolCalls[i];
        if (call === undefined) {continue;}
        const outcome = await this.executeToolCall(call, turn, onEvent, signal);
        this.session.append(outcome.message);
        toolCallsCount += 1;
        // 取消打断了这批调用：剩余调用不补结果会破坏"调用-结果配对"的 wire 合法性，
        // 逐个补同一段取消文案后再收场。
        if (outcome.cancelled) {
          for (const rest of toolCalls.slice(i + 1)) {
            this.session.append(this.finishCancelledCall(rest, turn, Date.now(), onEvent).message);
            toolCallsCount += 1;
          }
          return this.finishCancelled(turn, usageTotal, toolCallsCount, lastFoldedIds);
        }
      }
    }
    return {
      text, turns: maxTurns, finishReason: 'max_turns',
      toolCallsCount,
      ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
      ...(lastFoldedIds.length > 0 ? { folded: lastFoldedIds } : {}),
    };
  }

  async runStream(
    userInput: string | MessageContent,
    onText: (delta: string) => void = () => {},
    maxTurns: number = this.defaultMaxTurns,
    onEvent?: AgentEventHandler,
    signal?: AbortSignal,
  ): Promise<AgentRunResult> {
    this.session.append(createUserMessage(userInput));

    let lastText = '';
    let usageTotal: TokenUsage | undefined;
    let toolCallsCount = 0;
    let lastFoldedIds: readonly string[] = [];

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      if (isCancelled(signal) || (this.remainingWorkMs?.() ?? Infinity) <= 0) {
        return this.finishCancelled(turn, usageTotal, toolCallsCount, lastFoldedIds);
      }
      const llmStart = Date.now();
      let text = '';
      let finishReason: string | undefined;
      let turnUsage: TokenUsage | undefined;
      const pending = new Map<number, { id: string; name: string; argumentsRaw: string }>();
      // 发送前投影（与 run 同机制）：旧工具结果折叠为 stub。
      const plan = projectForModel(this.session.getHistory(), this.freshTurns);
      lastFoldedIds = plan.foldedIds;

      try {
        const stream = this.llm.chatStream(plan.messages, this.chatOptions(signal));
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta') {
            text += chunk.delta;
            onText(chunk.delta);
          } else if (chunk.type === 'tool-call-delta') {
            const existing = pending.get(chunk.index);
            if (existing === undefined) {
              pending.set(chunk.index, { id: chunk.id ?? '', name: chunk.name ?? '', argumentsRaw: chunk.argumentsDelta });
            } else {
              if (chunk.id !== undefined) {existing.id = chunk.id;}
              if (chunk.name !== undefined) {existing.name = chunk.name;}
              existing.argumentsRaw += chunk.argumentsDelta;
            }
          } else if (chunk.type === 'usage') {
            turnUsage = addUsage(turnUsage, chunk.usage);
            usageTotal = addUsage(usageTotal, chunk.usage);
          } else if (chunk.type === 'end') {finishReason = chunk.finishReason;}
        }
      } catch (error: unknown) {
        if (isCancelled(signal)) {
          // 流式半途取消：未成形的 assistant 不进窗口（历史里没有"半句话"可补配），
          // user 消息孤立存在是合法形态。
          return this.finishCancelled(turn, usageTotal, toolCallsCount, lastFoldedIds);
        }
        return {
          text: '', turns: turn, finishReason: 'error',
          error: error instanceof Error ? error.message : String(error),
          toolCallsCount,
          ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
          ...(lastFoldedIds.length > 0 ? { folded: lastFoldedIds } : {}),
        };
      }

      const toolCalls: ToolCall[] = [...pending.entries()]
        .sort(([indexA], [indexB]) => indexA - indexB)
        .map(([, acc]) => ({
          id: acc.id, name: acc.name,
          arguments: parseToolArguments(acc.argumentsRaw),
        }));

      lastText = text;
      this.session.append(createAssistantMessage(text, toolCalls.length > 0 ? toolCalls : undefined));
      onEvent?.({
        type: 'llm-done', turn, ms: Date.now() - llmStart,
        ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
        toolCallCount: toolCalls.length,
      });

      if (toolCalls.length === 0) {
        if (finishReason === 'length' && text.length === 0) {
          throw new Error('Model output truncated by length limit');
        }
        return {
          text, turns: turn, finishReason: 'stop',
          toolCallsCount,
          ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
          ...(lastFoldedIds.length > 0 ? { folded: lastFoldedIds } : {}),
        };
      }
      for (let i = 0; i < toolCalls.length; i += 1) {
        const call = toolCalls[i];
        if (call === undefined) {continue;}
        const outcome = await this.executeToolCall(call, turn, onEvent, signal);
        this.session.append(outcome.message);
        toolCallsCount += 1;
        if (outcome.cancelled) {
          for (const rest of toolCalls.slice(i + 1)) {
            this.session.append(this.finishCancelledCall(rest, turn, Date.now(), onEvent).message);
            toolCallsCount += 1;
          }
          return this.finishCancelled(turn, usageTotal, toolCallsCount, lastFoldedIds);
        }
      }
    }
    return {
      text: lastText, turns: maxTurns, finishReason: 'max_turns',
      toolCallsCount,
      ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
      ...(lastFoldedIds.length > 0 ? { folded: lastFoldedIds } : {}),
    };
  }

  private chatOptions(signal?: AbortSignal): ChatOptions {
    return {
      ...(this.tools.length > 0 ? { tools: this.tools } : {}),
      ...(this.modelDefaults.temperature !== undefined ? { temperature: this.modelDefaults.temperature } : {}),
      ...(this.modelDefaults.topP !== undefined ? { topP: this.modelDefaults.topP } : {}),
      ...(this.modelDefaults.maxTokens !== undefined ? { maxTokens: this.modelDefaults.maxTokens } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };
  }

  /**
   * 执行一次工具调用并把结局编成 tool 消息（返回值带 cancelled 供循环收场）。
   * 三道出口共用一个 race：执行完成、挂钟截止、外部取消——后两者不依赖工具自觉，
   * 循环的掌控力由此兜底；配合档见 types/tool.ts 的 ToolContext 说明。
   */
  private async executeToolCall(
    call: ToolCall, turn: number, onEvent: AgentEventHandler | undefined, signal?: AbortSignal,
  ): Promise<{ message: Message; cancelled: boolean }> {
    const start = Date.now();
    onEvent?.({ type: 'tool-start', turn, name: call.name, args: call.arguments });

    const remaining = this.remainingWorkMs?.() ?? Infinity;
    if (isCancelled(signal) || remaining <= 0) {return this.finishCancelledCall(call, turn, start, onEvent);}
    const tool = this.tools.find((candidate) => candidate.name === call.name);
    if (tool === undefined) {
      // 回喂里提示模型改用可用工具，减少固执重试。
      const note = `Unknown tool "${call.name}". Available tools:${this.toolNames()}。请改用可用工具。`;
      onEvent?.({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok: false, bytes: note.length, error: '未知工具' });
      return { message: createToolMessage(call.id, note, true), cancelled: false };
    }

    const declared = tool.timeoutMs ?? this.toolTimeoutMs;
    // 硬顶存在时封顶到 min：声明为 0（不限）也受顶——否则"不限"+顶=不限，顶形同虚设。
    const timeoutMs = this.toolTimeoutCapMs > 0
      ? (declared > 0 ? Math.min(declared, this.toolTimeoutCapMs) : this.toolTimeoutCapMs)
      : declared;
    const budgetLimited = remaining <= (timeoutMs > 0 ? timeoutMs : Infinity) && Number.isFinite(remaining);
    const deadlineMs = Math.min(timeoutMs > 0 ? timeoutMs : Infinity, remaining);
    const deadline = Number.isFinite(deadlineMs) ? AbortSignal.timeout(Math.floor(deadlineMs)) : undefined;
    const inner = deadline !== undefined && signal !== undefined
      ? AbortSignal.any([signal, deadline])
      : signal ?? deadline;

    const execution = tool.execute(call.arguments, { sessionId: this.session.id, ...(inner !== undefined ? { signal: inner } : {}) });
    // 统一收敛成 settled：done/thrown 两态——契约上工具不该抛（预期内失败走 ok:false），
    // 抛了视作 bug 但仍回喂不断循环。被放弃的迟到结果无处安放：settled 已把 rejection
    // 收敛成正常 resolve，不会 unhandled；其副作用已发生的就是发生了（留痕档代价）。
    const settled: Promise<CallOutcome> = execution
      .then((result): CallOutcome => ({ kind: 'done', result }))
      .catch((error: unknown): CallOutcome => ({ kind: 'thrown', reason: error instanceof Error ? error.message : String(error) }));

    const aborters: Array<Promise<CallOutcome>> = [];
    if (deadline !== undefined) {aborters.push(onAbortSignal(deadline).then(() => (budgetLimited ? { kind: 'cancelled' } : { kind: 'timeout', timeoutMs }) as CallOutcome));}
    if (signal !== undefined) {aborters.push(onAbortSignal(signal).then(() => ({ kind: 'cancelled' }) as CallOutcome));}

    const outcome: CallOutcome = aborters.length === 0
      ? await settled
      : await Promise.race([settled, ...aborters]);

    if (outcome.kind === 'cancelled') {
      return this.finishCancelledCall(call, turn, start, onEvent);
    }
    if (outcome.kind === 'timeout') {
      const note = `Tool "${call.name}" timed out after ${outcome.timeoutMs}ms and was abandoned；若该动作有副作用，重试前先核对现状，勿盲目重发。`;
      onEvent?.({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok: false, bytes: note.length, error: '超时' });
      return { message: createToolMessage(call.id, note, true), cancelled: false };
    }
    if (outcome.kind === 'thrown') {
      const note = `Tool "${call.name}" threw:${outcome.reason}。请改用其他方法或直接告知用户。`;
      onEvent?.({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok: false, bytes: outcome.reason.length, error: outcome.reason });
      return { message: createToolMessage(call.id, note, true), cancelled: false };
    }

    // 三道出口共用一个 race：执行完成、挂钟截止、外部取消——后两者不依赖工具自觉。
    // race 已选定赢家，这里不再叠加判定：工具真完成了就认它的结果（副作用确实发生了，
    // 谎称"未产出结果"会破坏取消文案的如实性，也会让重放与审计失真）；预算撞线由
    // 下一轮轮首的 remainingWorkMs 拦住，既不破配对也不冒充史实。
    const result = outcome.result;
    if (result.ok) {
      onEvent?.({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok: true, bytes: result.data.length });
      return { message: createToolMessage(call.id, result.data, false), cancelled: false };
    }
    const note = `Tool "${call.name}" failed:${result.error}。若反复失败，请改用其他方法或直接告知用户。`;
    onEvent?.({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok: false, bytes: result.error.length, error: result.error });
    return { message: createToolMessage(call.id, note, true), cancelled: false };
  }

  /** 取消档的统一文案：只含工具名，零时钟零随机——与 stub 同守确定性纪律。 */
  private finishCancelledCall(
    call: ToolCall, turn: number, start: number, onEvent?: AgentEventHandler,
  ): { message: Message; cancelled: true } {
    const note = `Tool "${call.name}" was cancelled by the user; no result was produced.`;
    onEvent?.({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok: false, bytes: note.length, error: '已取消' });
    return { message: createToolMessage(call.id, note, true), cancelled: true };
  }

  private finishCancelled(
    turn: number, usageTotal: TokenUsage | undefined, toolCallsCount: number, folded: readonly string[],
  ): AgentRunResult {
    return {
      text: '', turns: turn, finishReason: 'cancelled', error: '已取消', toolCallsCount,
      ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
      ...(folded.length > 0 ? { folded } : {}),
    };
  }

  private toolNames(): string {return this.tools.map((tool) => tool.name).join(', ') || 'none';}
}

/** signal 的 promise 视图：已 abort 即立刻兑现，否则等 abort 事件。 */
function onAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {return Promise.resolve();}
  return new Promise((resolvePromise) => {
    signal.addEventListener('abort', () => {resolvePromise();}, { once: true });
  });
}

/**
 * "外层是否已取消"的查询函数。必须是函数而不能就地读属性：轮首的
 * `if (signal?.aborted === true) return` 会让类型检查把后续读点收窄成恒 false，
 * 而 aborted 恰恰会在 await 之后改变——取消判定的生命力就在跨越 await 上。
 */
function isCancelled(signal?: AbortSignal): boolean {return signal?.aborted === true;}
