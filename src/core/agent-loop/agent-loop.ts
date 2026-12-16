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
 *   收尾走 finishReason='cancelled'。判定一律走 utils/abort：就地读 signal.aborted
 *   会被类型检查收窄成恒 false（见该文件）。
 * 两者的历史善后是同一条纪律：一旦助手的调用已进窗口，对应 tool 消息必须补上才能
 * 收场（wire 合法性），文案只含工具名与配置常量——不含时钟与随机量，与折叠投影共用
 * 同一条确定性纪律，continue 重放字节一致。已发生的 token 用量照旧并入本轮。
 */
import type {
  ChatOptions, ChatResponse, LLMProvider, Message, MessageContent, Tool, ToolCall, ToolCallArguments, TokenUsage,
} from '../../types/index.js';
import type { Session } from '../../implementations/session/index.js';
import { createAssistantMessage, createToolMessage, createUserMessage, extractText } from './messages.js';
import { projectForModel, type ToolProjectionOptions } from './fold.js';
import { aborted } from '../../utils/abort.js';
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
  readonly toolProjection?: ToolProjectionOptions;
  /** 全局单次工具调用截止（毫秒）；工具自带 timeoutMs 优先。0/省略 = 不限。 */
  readonly toolTimeoutMs?: number;
  /**
   * 同轮并发工具调用上限（缺省 8，最小 1）。并行组按此值切块逐块执行，结果仍按调用
   * 索引写回。没有上限时模型一轮发几十个抓取会同时打出去：站点限流是接口级的
   * （见 docs/measurements.md 的 B 站实例），本地 fd/内存也会一起吃紧。
   */
  readonly maxParallelTools?: number;
  /**
   * 运行级硬顶（毫秒）：存在时把"有效截止"封顶到 min(声明值, 本值)——连工具自声明的
   * 豁免也管。有界场景（评测单题预算）必需：长任务工具声明的十几分钟豁免在无限预算
   * 下是特性，在十分钟一题的预算下就是吞金兽。0/省略 = 不设顶。
   */
  readonly toolTimeoutCapMs?: number;
  /** Monotonic work time left; zero prevents starting another model or tool call. */
  readonly remainingWorkMs?: () => number;
  /** 工作期限前的模型收束窗口；窗口内拒绝工具，但保留调用与结果配对。 */
  readonly toolResultReserveMs?: number;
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
  /**
   * 答案是在**收束窗**内交回的：轮次已到顶，或剩余工作时间已跌进 toolResultReserveMs——
   * 那一刻起循环停止供给工具，模型只能在已有证据上作答。
   *
   * 没有这个字段，被截断的作答与自然收束同形（都是 finishReason:'stop'），而两者含义相反：
   * 前者说明"检索没做完就被迫收口"，是限时跑分里最该知道的失败模式。上一轮实测 6 题里
   * 5 题 turns 恰好等于 maxTurns，复盘时看不出这层，只能靠猜。
   */
  readonly finalized?: boolean;
}

/** 单次工具调用冲刺的四档结局：正常返回 / 抛异常（视为 bug 但仍回喂）/ 挂钟截止 / 外部取消。后三档文案是常量拼名，确定性同 stub。 */
type RaceOutcome =
  | { readonly kind: 'done'; readonly result: Awaited<ReturnType<Tool['execute']>> }
  | { readonly kind: 'thrown'; readonly reason: string }
  | { readonly kind: 'timeout'; readonly timeoutMs: number }
  | { readonly kind: 'tool-window-closed' }
  | { readonly kind: 'cancelled' };

/**
 * 一次工具调用的完整产物：写回窗口的消息、是否取消、以及按序发射的事件。
 *
 * 执行与呈现分离：executeToolCall 只"算"不"发"，把事件随结果返回，由调用方决定发射时机。
 * 这样并行组可以先并发取回全部结果，再按调用在消息里的原始顺序发射事件与写回消息——
 * 窗口顺序与事件顺序都与调用索引一致，重放字节一致，呈现层的单槽配对也成立。
 */
interface CallResult {
  readonly message: Message;
  readonly cancelled: boolean;
  readonly events: readonly AgentEvent[];
}

/**
 * 一次 run 的累加账本：两个入口共用，收场字段因此在 result() 里只拼装一次。
 * 可变是刻意的——循环里逐项累加，交给 helper 时不必再传四个并列参数。
 */
interface LoopLedger {
  usage?: TokenUsage;
  toolCalls: number;
  folded: readonly string[];
}

/** 收束窗那一轮的闸门结论（finalizing 为真时本轮不再供给工具）。 */
type GoGate = { readonly kind: 'go'; readonly finalizing: boolean; readonly modelSignal?: AbortSignal };

/** 轮首闸门：继续本轮，还是取消/工作窗耗尽即收场。 */
type TurnGate = { readonly kind: 'out' } | GoGate;

export class AgentLoop {
  private readonly llm: LLMProvider;
  private readonly session: Session;
  private readonly tools: readonly Tool[];
  private readonly defaultMaxTurns: number;
  private readonly modelDefaults: ModelDefaults;
  private readonly freshTurns: number;
  private readonly toolProjection: ToolProjectionOptions | undefined;
  private readonly toolTimeoutMs: number;
  private readonly maxParallelTools: number;
  private readonly toolTimeoutCapMs: number;
  private readonly toolResultReserveMs: number;
  private readonly remainingWorkMs: (() => number) | undefined;

  constructor(options: AgentLoopOptions) {
    this.llm = options.llm;
    this.session = options.session;
    this.tools = options.tools ?? [];
    this.defaultMaxTurns = options.maxTurns;
    this.modelDefaults = options.modelDefaults ?? {};
    this.freshTurns = options.freshTurns ?? 0;
    this.toolProjection = options.toolProjection;
    this.toolTimeoutMs = options.toolTimeoutMs ?? 0;
    this.maxParallelTools = Math.max(1, Math.floor(options.maxParallelTools ?? 8));
    this.toolTimeoutCapMs = options.toolTimeoutCapMs ?? 0;
    this.remainingWorkMs = options.remainingWorkMs;
    this.toolResultReserveMs = options.toolResultReserveMs ?? 0;
  }

  /**
   * 非流式一轮到底。与 runStream 的差别只剩"怎么取回这轮的助手消息"：
   * 轮首闸门、失败分流、答案判定、工具回合收场、结果拼装全部走同一批私有方法。
   *
   * 为什么必须共用：这两段此前各自 ~90 行、逐条复刻同一套收场判定。取消语义、收束窗判据、
   * 用量累加任何一条改在一处而漏另一处，就会得到"流式与非流式跑分不同形"——那正是最贵的一类
   * 差异（本地测的是一条路，交卷走的是另一条）。
   */
  async run(
    userInput: string | MessageContent,
    maxTurns: number = this.defaultMaxTurns,
    onEvent?: AgentEventHandler,
    signal?: AbortSignal,
  ): Promise<AgentRunResult> {
    this.session.append(createUserMessage(userInput));
    const ledger: LoopLedger = { toolCalls: 0, folded: [] };
    let text = '';

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      const gate = this.beginTurn(signal, turn, maxTurns);
      if (gate.kind === 'out') {return this.finishCancelled(turn, ledger);}
      const began = Date.now();
      // 发送前投影：旧工具结果折叠为 stub；id 清单持续覆盖，留下的即末次发送所见。
      const plan = projectForModel(this.session.getHistory(), this.freshTurns, this.toolProjection);
      ledger.folded = plan.foldedIds;

      let response: ChatResponse;
      try {
        response = await this.llm.chat(this.modelInput(plan.messages, gate.finalizing), this.chatOptions(gate.modelSignal, gate.finalizing));
      } catch (error: unknown) {
        const failed = this.modelFailure(error, gate, turn, maxTurns, signal, ledger);
        if (failed.kind === 'result') {return failed.result;}
        continue;
      }
      this.tally(ledger, response.usage);

      const assistantMessage = response.message;
      this.session.append(assistantMessage);
      text = extractText(assistantMessage);
      const toolCalls = assistantMessage.toolCalls ?? [];
      onEvent?.({
        type: 'llm-done', turn, ms: Date.now() - began,
        ...(response.usage !== undefined ? { usage: response.usage } : {}),
        toolCallCount: toolCalls.length,
      });

      const answered = this.answered(text, response.finishReason, toolCalls, turn, ledger, gate.finalizing);
      if (answered !== undefined) {return answered;}
      const closed = await this.toolRound(toolCalls, turn, gate, signal, ledger, onEvent);
      if (closed !== undefined) {return closed;}
    }
    return this.result('max_turns', text, maxTurns, ledger);
  }

  async runStream(
    userInput: string | MessageContent,
    onText: (delta: string) => void = () => {},
    maxTurns: number = this.defaultMaxTurns,
    onEvent?: AgentEventHandler,
    signal?: AbortSignal,
  ): Promise<AgentRunResult> {
    this.session.append(createUserMessage(userInput));
    const ledger: LoopLedger = { toolCalls: 0, folded: [] };
    let lastText = '';

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      const gate = this.beginTurn(signal, turn, maxTurns);
      if (gate.kind === 'out') {return this.finishCancelled(turn, ledger);}
      const began = Date.now();
      let text = '';
      let finishReason: string | undefined;
      let turnUsage: TokenUsage | undefined;
      const pending = new Map<number, { id: string; name: string; argumentsRaw: string }>();
      // 发送前投影（与 run 同机制）：旧工具结果折叠为 stub。
      const plan = projectForModel(this.session.getHistory(), this.freshTurns, this.toolProjection);
      ledger.folded = plan.foldedIds;

      try {
        const stream = this.llm.chatStream(this.modelInput(plan.messages, gate.finalizing), this.chatOptions(gate.modelSignal, gate.finalizing));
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
            // 用量在流里就到齐，此处直接进账本（不像 run 那样在轮末再 tally 一次，否则会翻倍）。
            turnUsage = addUsage(turnUsage, chunk.usage);
            ledger.usage = addUsage(ledger.usage, chunk.usage);
          } else if (chunk.type === 'end') {finishReason = chunk.finishReason;}
        }
      } catch (error: unknown) {
        const failed = this.modelFailure(error, gate, turn, maxTurns, signal, ledger);
        if (failed.kind === 'result') {return failed.result;}
        continue;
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
        type: 'llm-done', turn, ms: Date.now() - began,
        ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
        toolCallCount: toolCalls.length,
      });

      const answered = this.answered(text, finishReason, toolCalls, turn, ledger, gate.finalizing);
      if (answered !== undefined) {return answered;}
      const closed = await this.toolRound(toolCalls, turn, gate, signal, ledger, onEvent);
      if (closed !== undefined) {return closed;}
    }
    return this.result('max_turns', lastText, maxTurns, ledger);
  }

  /**
   * 轮首那道共用的闸门。
   *
   * 收束窗的判据只在这里定义一次：**轮次到顶**或**剩余工作窗只剩预留量**，都从本轮起停止给
   * 模型工具（见 modelInput/chatOptions）。此前这条式子在两个入口各抄一遍，"限时到点先收口再
   * 交卷"这个行为要改就得同时改两处。
   */
  private beginTurn(signal: AbortSignal | undefined, turn: number, maxTurns: number): TurnGate {
    if (aborted(signal) || (this.remainingWorkMs?.() ?? Infinity) <= 0) {return { kind: 'out' };}
    const finalizing = this.toolResultReserveMs > 0
      && (turn === maxTurns || (this.remainingWorkMs?.() ?? Infinity) <= this.toolResultReserveMs);
    const modelSignal = this.modelSignal(signal, finalizing);
    return { kind: 'go', finalizing, ...(modelSignal !== undefined ? { modelSignal } : {}) };
  }

  /**
   * 模型请求失败后的分流（两个入口共用）：外部取消即收场；收束窗外的中途掐断另起一轮重试；
   * 其余作为 error 交回。返回 retry 时调用方 continue。
   */
  private modelFailure(
    error: unknown, gate: GoGate, turn: number, maxTurns: number, signal: AbortSignal | undefined, ledger: LoopLedger,
  ): { readonly kind: 'retry' } | { readonly kind: 'result'; readonly result: AgentRunResult } {
    if (aborted(signal)) {return { kind: 'result', result: this.finishCancelled(turn, ledger) };}
    // 非收束窗的那次掐断来自 modelSignal 的工具边界超时：本轮还没产出，重试不重复计费答案。
    if (!gate.finalizing && aborted(gate.modelSignal) && turn < maxTurns) {return { kind: 'retry' };}
    const reason = error instanceof Error ? error.message : String(error);
    return { kind: 'result', result: this.result('error', '', turn, ledger, reason) };
  }

  /** 无工具调用即视为答案；空正文配 length 是截断不是收束，按 bug 抛出（与抽取前一致）。 */
  private answered(
    text: string, finishReason: string | undefined, toolCalls: readonly ToolCall[],
    turn: number, ledger: LoopLedger, finalizing: boolean,
  ): AgentRunResult | undefined {
    if (toolCalls.length > 0) {return undefined;}
    if (finishReason === 'length' && text.length === 0) {
      throw new Error('Model output truncated by length limit');
    }
    return { ...this.result('stop', text, turn, ledger), ...(finalizing ? { finalized: true } : {}) };
  }

  /** 本轮工具的回合：执行、入账，返回 undefined 表示继续下一轮，返回值即收场结论。 */
  private async toolRound(
    toolCalls: readonly ToolCall[], turn: number, gate: GoGate, signal: AbortSignal | undefined,
    ledger: LoopLedger, onEvent?: AgentEventHandler,
  ): Promise<AgentRunResult | undefined> {
    const batch = await this.runToolCalls(toolCalls, turn, gate.finalizing, onEvent, signal);
    ledger.toolCalls += batch.count;
    // cancel 已由 runToolCalls 给剩余调用补好回执，配对完整后收场；
    // 收束窗内工具一律被拒（finishToolWindow），同样在此收场。
    return batch.cancelled || gate.finalizing ? this.finishCancelled(turn, ledger) : undefined;
  }

  /** 本轮用量进账本（流式路径在 chunk 里直接入账，不走这里）。 */
  private tally(ledger: LoopLedger, usage: TokenUsage | undefined): void {
    if (usage !== undefined) {ledger.usage = addUsage(ledger.usage, usage);}
  }

  /** 收场结果的唯一拼装处：缺席字段不进对象。 */
  private result(
    finishReason: AgentFinishReason, text: string, turns: number, ledger: LoopLedger, error?: string,
  ): AgentRunResult {
    return {
      text, turns, finishReason, toolCallsCount: ledger.toolCalls,
      ...(ledger.usage !== undefined ? { usage: ledger.usage } : {}),
      ...(ledger.folded.length > 0 ? { folded: ledger.folded } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  }

  /** Stop a search-phase model request at the tool boundary, not inside the reserved final turn. */  /** Stop a search-phase model request at the tool boundary, not inside the reserved final turn. */
  private modelSignal(signal: AbortSignal | undefined, finalizing: boolean): AbortSignal | undefined {
    const remaining = this.remainingWorkMs?.() ?? Infinity;
    if (finalizing || this.toolResultReserveMs <= 0 || !Number.isFinite(remaining)) {return signal;}
    const cutoff = AbortSignal.timeout(Math.max(0, Math.ceil(remaining - this.toolResultReserveMs)));
    return signal === undefined ? cutoff : AbortSignal.any([signal, cutoff]);
  }

  private modelInput(messages: readonly Message[], finalizing: boolean): readonly Message[] {
    return finalizing
      ? [...messages, createUserMessage('工具阶段已结束。现在直接用已核实的信息回答原题：给出你最有把握的答案并简述依据；确实无法确定时，再交代已找到的证据和未解决之处。不要再请求工具。')]
      : messages;
  }

  private chatOptions(signal?: AbortSignal, finalizing = false): ChatOptions {
    return {
      ...(!finalizing && this.tools.length > 0 ? { tools: this.tools } : {}),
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
   *
   * 执行与呈现分离：不直接发射事件，而是把事件随结果返回（事件里的 ms 已在此测好）。
   * 调用方据此按调用顺序发射与写回窗口，使并行执行也能保持确定性顺序。
   */
  private async executeToolCall(
    call: ToolCall, turn: number, signal?: AbortSignal,
  ): Promise<CallResult> {
    const start = Date.now();
    const events: AgentEvent[] = [{ type: 'tool-start', turn, name: call.name, args: call.arguments }];
    const resultEvent = (ok: boolean, bytes: number, error?: string): void => {
      events.push({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok, bytes, ...(error !== undefined ? { error } : {}) });
    };

    const remaining = this.remainingWorkMs?.() ?? Infinity;
    if (aborted(signal) || remaining <= 0) {return this.finishCancelledCall(call, turn);}
    const toolRemaining = remaining - this.toolResultReserveMs;
    if (toolRemaining <= 0) {return this.finishToolWindow(call, turn);}
    const tool = this.tools.find((candidate) => candidate.name === call.name);
    if (tool === undefined) {
      // 回喂里提示模型改用可用工具，减少固执重试。
      const note = `Unknown tool "${call.name}". Available tools:${this.toolNames()}。请改用可用工具。`;
      resultEvent(false, note.length, '未知工具');
      return { message: createToolMessage(call.id, note, true), cancelled: false, events };
    }

    const declared = tool.timeoutMs ?? this.toolTimeoutMs;
    // 硬顶存在时封顶到 min：声明为 0（不限）也受顶——否则"不限"+顶=不限，顶形同虚设。
    const timeoutMs = this.toolTimeoutCapMs > 0
      ? (declared > 0 ? Math.min(declared, this.toolTimeoutCapMs) : this.toolTimeoutCapMs)
      : declared;
    const budgetLimited = toolRemaining <= (timeoutMs > 0 ? timeoutMs : Infinity) && Number.isFinite(toolRemaining);
    const deadlineMs = Math.min(timeoutMs > 0 ? timeoutMs : Infinity, toolRemaining);
    const deadline = Number.isFinite(deadlineMs) ? AbortSignal.timeout(Math.floor(deadlineMs)) : undefined;
    const inner = deadline !== undefined && signal !== undefined
      ? AbortSignal.any([signal, deadline])
      : signal ?? deadline;

    // deadlineAtMs：本次调用的绝对截止。长循环工具（整站爬取、批量下载）据此在被 race 放弃
    // **之前**自行收轮、交回已得的部分结果；不读它的工具行为一字不变。
    const deadlineAtMs = deadline !== undefined ? Date.now() + Math.floor(deadlineMs) : undefined;
    const execution = tool.execute(call.arguments, {
      sessionId: this.session.id,
      ...(inner !== undefined ? { signal: inner } : {}),
      ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
    });
    // 统一收敛成 settled：done/thrown 两态——契约上工具不该抛（预期内失败走 ok:false），
    // 抛了视作 bug 但仍回喂不断循环。被放弃的迟到结果无处安放：settled 已把 rejection
    // 收敛成正常 resolve，不会 unhandled；其副作用已发生的就是发生了（留痕档代价）。
    const settled: Promise<RaceOutcome> = execution
      .then((result): RaceOutcome => ({ kind: 'done', result }))
      .catch((error: unknown): RaceOutcome => ({ kind: 'thrown', reason: error instanceof Error ? error.message : String(error) }));

    const aborters: Array<Promise<RaceOutcome>> = [];
    if (deadline !== undefined) {
      aborters.push(onAbortSignal(deadline).then((): RaceOutcome => {
        if (!budgetLimited) {return { kind: 'timeout', timeoutMs };}
        return { kind: this.toolResultReserveMs > 0 ? 'tool-window-closed' : 'cancelled' };
      }));
    }
    if (signal !== undefined) {aborters.push(onAbortSignal(signal).then(() => ({ kind: 'cancelled' }) as RaceOutcome));}

    const outcome: RaceOutcome = aborters.length === 0
      ? await settled
      : await Promise.race([settled, ...aborters]);

    if (outcome.kind === 'tool-window-closed') {return this.finishToolWindow(call, turn);}
    if (outcome.kind === 'cancelled') {return this.finishCancelledCall(call, turn);}
    if (outcome.kind === 'timeout') {
      const note = `Tool "${call.name}" timed out after ${outcome.timeoutMs}ms and was abandoned；若该动作有副作用，重试前先核对现状，勿盲目重发。`;
      resultEvent(false, note.length, '超时');
      return { message: createToolMessage(call.id, note, true), cancelled: false, events };
    }
    if (outcome.kind === 'thrown') {
      const note = `Tool "${call.name}" threw:${outcome.reason}。请改用其他方法或直接告知用户。`;
      resultEvent(false, outcome.reason.length, outcome.reason);
      return { message: createToolMessage(call.id, note, true), cancelled: false, events };
    }

    // 三道出口共用一个 race：执行完成、挂钟截止、外部取消——后两者不依赖工具自觉。
    // race 已选定赢家，这里不再叠加判定：工具真完成了就认它的结果（副作用确实发生了，
    // 谎称"未产出结果"会破坏取消文案的如实性，也会让重放与审计失真）；预算撞线由
    // 下一轮轮首的 remainingWorkMs 拦住，既不破配对也不冒充史实。
    const result = outcome.result;
    if (result.ok) {
      resultEvent(true, result.data.length);
      return { message: createToolMessage(call.id, result.data, false), cancelled: false, events };
    }
    const note = `Tool "${call.name}" failed:${result.error}。若反复失败，请改用其他方法或直接告知用户。`;
    resultEvent(false, result.error.length, result.error);
    return { message: createToolMessage(call.id, note, true), cancelled: false, events };
  }

  private finishToolWindow(call: ToolCall, turn: number): CallResult {
    const note = `Tool "${call.name}" 未交回结果：工具工作窗口结束。请立即用已核实的信息作答，不再调用工具；如有未完成项请说明。`;
    return {
      message: createToolMessage(call.id, note, true), cancelled: false,
      events: [{ type: 'tool-result', turn, name: call.name, ms: 0, ok: false, bytes: note.length, error: '工具窗口结束' }],
    };
  }

  /** 取消档的统一文案：只含工具名，零时钟零随机——与 stub 同守确定性纪律。 */
  private finishCancelledCall(call: ToolCall, turn: number): CallResult {
    const note = `Tool "${call.name}" was cancelled by the user; no result was produced.`;
    return {
      message: createToolMessage(call.id, note, true), cancelled: true,
      events: [{ type: 'tool-start', turn, name: call.name, args: {} }, { type: 'tool-result', turn, name: call.name, ms: 0, ok: false, bytes: note.length, error: '已取消' }],
    };
  }

  /**
   * 执行并写回一条 assistant 消息里的全部工具调用。
   *
   * 把相邻且都声明 'parallel' 的调用分成一组，按 maxParallelTools 切块并发执行；其余逐个执行。所有结果收齐后，
   * 严格按调用在消息里的原始索引：发射事件、写回消息、计数。这保证：
   * - 窗口消息顺序 = 调用顺序 → 跨进程重放字节一致；
   * - 事件按序成对发射 → 呈现层单槽配对成立；
   * - 任一调用取消后，其后的调用一律补取消回执（不再采用它们的真实结果），保住配对。
   * 并行组内部若取消信号到来，多个调用会同时返回 cancelled；按序处理时第一个即触发善后。
   */
  private async runToolCalls(
    toolCalls: readonly ToolCall[], turn: number, finalizing: boolean,
    onEvent: AgentEventHandler | undefined, signal?: AbortSignal,
  ): Promise<{ count: number; cancelled: boolean }> {
    const results: CallResult[] = new Array(toolCalls.length);
    let i = 0;
    while (i < toolCalls.length) {
      const call = toolCalls[i];
      if (call === undefined) {i += 1; continue;}
      const tool = finalizing ? undefined : this.tools.find((candidate) => candidate.name === call.name);
      if (tool?.concurrency === 'parallel') {
        // 收集相邻的同声明调用，整组并发。只收已定义项，配对索引一起带走。
        const group: Array<{ index: number; call: ToolCall }> = [];
        let j = i;
        while (j < toolCalls.length) {
          const next = toolCalls[j];
          if (next === undefined) {j += 1; continue;}
          const nextTool = this.tools.find((candidate) => candidate.name === next.name);
          if (nextTool?.concurrency !== 'parallel') {break;}
          group.push({ index: j, call: next });
          j += 1;
        }
        // 按上限切块：块内并发、块间顺序。结果一律按调用索引落进稀疏数组，
        // 写回阶段仍严格按索引——分批不改变重放字节一致与事件配对。
        for (let start = 0; start < group.length; start += this.maxParallelTools) {
          const chunk = group.slice(start, start + this.maxParallelTools);
          const settled = await Promise.all(chunk.map((entry) => this.executeToolCall(entry.call, turn, signal)));
          chunk.forEach((entry, k) => {
            const result = settled[k];
            if (result !== undefined) {results[entry.index] = result;}
          });
        }
        i = j;
      } else {
        results[i] = finalizing
          ? this.finishToolWindow(call, turn)
          : await this.executeToolCall(call, turn, signal);
        i += 1;
      }
    }

    // 按索引顺序发射事件并写回窗口。已取回的结果一律照实写回：并行组一起起跑，索引靠后的调用
    // 很可能已经完成，把它的真实产出改写成"未产出结果"会让记录与事实不符（副作用确实发生了）。
    // 只有从未执行的调用才补取消回执——配对完整与事实为真因此同时成立。
    let count = 0;
    let cancelled = false;
    for (let index = 0; index < toolCalls.length; index += 1) {
      const call = toolCalls[index];
      if (call === undefined) {continue;}
      const result = results[index] ?? (cancelled ? this.finishCancelledCall(call, turn) : undefined);
      if (result === undefined) {continue;}
      for (const event of result.events) {onEvent?.(event);}
      this.session.append(result.message);
      if (result.cancelled) {cancelled = true;}
      count += 1;
    }
    return { count, cancelled };
  }

  private finishCancelled(turn: number, ledger: LoopLedger): AgentRunResult {
    return { ...this.result('cancelled', '', turn, ledger), error: '已取消' };
  }

  private toolNames(): string {return this.tools.map((tool) => tool.name).join(', ') || 'none';}
}

/** signal 的 promise 视图：已 abort 即立刻兑现，否则等 abort 事件。 */
function onAbortSignal(signal: AbortSignal): Promise<void> {
  if (aborted(signal)) {return Promise.resolve();}
  return new Promise((resolvePromise) => {
    signal.addEventListener('abort', () => {resolvePromise();}, { once: true });
  });
}
