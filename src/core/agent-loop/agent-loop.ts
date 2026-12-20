/**
 * agent-loop.ts —— 循环编排：思考、行动、观察
 *
 * 一次运行把用户输入驱动到模型给出不含工具调用的最终回答为止。它只认三个注入
 * 契约：模型能对话、窗口能追加、工具能执行；装后端、工具由装配层决定。
 * 上下文压缩发生在循环开始之前。每轮工具的结构化事实经 onEvent 回调交给呈现适配器。
 *
 * 时间治理在本层，两处强制点都在循环手里：
 * - **单次调用挂钟截止**：工具执行被 race 上 deadline（工具自带 timeoutMs 优先，其次
 *   装配注入的全局值，0/省略=不限）。不配合的工具也必须把循环还回来：race 赢即回喂超时错误，
 *   迟到的执行结果直接丢弃。运行级硬上限 toolTimeoutCapMs 存在时连自声明豁免也封顶。
 * - **运行级取消**：每次 run/runStream 收一个外部 AbortSignal，循环在轮首、模型调用、
 *   工具执行三处响应；取消收尾走 finishReason='cancelled'。取消判定一律走 utils/abort。
 *
 * 取消与超时的善后是同一条规则：助手调用一旦进窗口，对应 tool 消息必须补上才能收场。
 * 超时/取消文案只含工具名与配置常量，确定性重放的纪律见 agent-loop/README；本文件只实现，不复述。
 */
import { createHash } from 'node:crypto';
import type {
  ChatOptions, ChatResponse, LLMProvider, Message, MessageContent, Tool, ToolCall, ToolCallArguments, TokenUsage,
} from '../../types/index.js';
import type { Session } from '../../implementations/session/index.js';
import { createAssistantMessage, createToolImageMessage, createToolMessage, createUserMessage, extractText } from './messages.js';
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
 * 运行过程事件（判别联合，供呈现层判别渲染）：
 * llm-done 一轮模型回复完成；
 * tool-start 即将执行（呈现层记时并参数摘要）；
 * tool-result 执行完毕。
 */
export type AgentEvent =
  | { readonly type: 'llm-done'; readonly turn: number; readonly ms: number; readonly usage?: TokenUsage; readonly toolCallCount: number }
  | { readonly type: 'tool-start'; readonly turn: number; readonly name: string; readonly args: ToolCallArguments }
  | { readonly type: 'tool-result'; readonly turn: number; readonly name: string; readonly ms: number; readonly ok: boolean; readonly chars: number; readonly error?: string };

export type AgentEventHandler = (event: AgentEvent) => void;

export interface AgentLoopOptions {
  readonly llm: LLMProvider;
  readonly session: Session;
  readonly maxTurns: number;
  readonly tools?: readonly Tool[];
  readonly modelDefaults?: ModelDefaults;
  /** 被迫收场时是否补一次无工具收束调用（缺省开）。*/
  readonly finalAnswerCall?: boolean;
  /** 保留全文的最近工具轮数（<=0 关闭）；装配层由 preset / config 解析后传入。 */
  readonly freshTurns: number;
  readonly toolProjection?: ToolProjectionOptions;
  /** 单次工具调用截止，0 = 不限；装配层由 config.defaults.toolTimeoutMs 传入。工具自带的 timeoutMs 优先级更高。 */
  readonly toolTimeoutMs: number;
  /** 同轮并发工具调用上限（最小 1）；装配层由 config.defaults.maxParallelTools 传入。结果按调用索引写回。*/
  readonly maxParallelTools: number;
  /** 运行级硬上限，把"有效截止"封顶到 min(声明值, 本值)，工具自声明的豁免也管。0 = 不设顶。*/
  readonly toolTimeoutCapMs: number;
  /** 剩余工作时间；防止启动另一个模型或工具调用。*/
  readonly remainingWorkMs?: () => number;
  /** 模型收束窗口大小；窗口内拒绝工具调用，保留调用与结果配对。0 = 不设窗。 */
  readonly toolResultReserveMs: number;
}

export type AgentFinishReason = 'stop' | 'max_turns' | 'error' | 'cancelled' | 'budget' | 'unknown' | 'finalized_failed';

export interface AgentRunResult {
  /** 本轮最终文本。 */
  readonly text: string;
  /** 实际执行的模型轮数。 */
  readonly turns: number;
  /** 收场原因。 */
  readonly finishReason: AgentFinishReason;
  /** 出错时的原因；正常收场时省略。 */
  readonly error?: string;
  readonly usage?: TokenUsage;
  readonly toolCallsCount: number;
  /**
   * 末次发送时被**真折叠**的工具调用 id（水位口径；投影本身是确定性重算，不靠它恢复）。
   * 预览裁剪不计入：那类结果原文仍在会话里，模型只是少看了中段，不是"没看到"。
   */
  readonly folded?: readonly string[];
  /**
   * 答案是在**收束窗**内交回的：轮次已到顶，或剩余工作时间已跌进 toolResultReserveMs——
   * 那一刻起循环停止供给工具，模型只能在已有证据上作答。
   *
   * 没有这个字段，被截断的作答与自然收束同形（都是 finishReason:'stop'），而两者含义相反：
   * 前者表示工作未完成就被迫收口，与自然结束的含义不同，须在结果里可区分。
   */
  readonly finalized?: boolean;
}

/** 同一调用连续得到相同结果的次数上限；达到后短路，避免模型在原地打转。 */
const REPEAT_LIMIT = 3;
/** 重复登记的时效；超时后重新计数，长会话里不会永久拦住同一调用。 */
const REPEAT_TTL_MS = 60_000;
/**
 * TTL 量的是**空闲间隔**而非调用总时长：从上次结果回来，到本次发起之间的等待。
 * 工具自身跑得久不应把计数清零——那正是慢工具永远不熔断的根因。
 */
const REPEAT_IDLE_MS = REPEAT_TTL_MS;
/** 重复登记簿条目上限，超出逐出最旧的条目。 */
const REPEAT_MEMO_CAP = 200;

/** 同类无效抓取熔断：连续这么多次无效的取回通道结果后，短路下一次同类别调用。 */
const INVALID_FETCH_LIMIT = 3;
/** 参与同类无效熔断的取回类工具；纯本地工具不在此列。 */
const INVALID_FETCH_TOOLS = new Set(['web-fetch', 'web-render', 'site-crawl', 'platform-extract']);

/** 硬失败中"换什么工具都是同一堵墙"的错误信号：与内容类失败分开计。 */
const WALL_FAILURE_RE = /\b403\b|\b404\b|\b429\b|\b50[023]\b|登录墙|风控|验证码|连接重置|CONNECTION_RESET|Bad Gateway|策略拒绝|不可达|unreachable/i;

/** 从工具调用参数里取目标 host；取不到返回 undefined（本地工具不参与按墙计数）。 */
function argumentHost(args: ToolCallArguments): string | undefined {
  const raw = args['url'] ?? args['target'];
  if (typeof raw !== 'string') {return undefined;}
  try {return new URL(raw).hostname.toLowerCase();} catch {return undefined;}
}

/**
 * 识别"抓到了但没用"的结果。判据看结果里的换通道信号与极短正文，
 * 不看具体 URL——分页参数不同、页脚每次略有差异的重复抓取因此也能被连续计数。
 * 硬失败也在这里判：只认"墙"类错误（403/502/登录墙/风控/连接重置/策略拒绝），
 * 超时与其他网络抖动不算——那些换通道可能就好了，快放弃会误伤流程性失败。
 */
function isInvalidFetch(name: string, result: { readonly ok: boolean; readonly data?: string; readonly error?: string }): boolean {
  if (!INVALID_FETCH_TOOLS.has(name)) {return false;}
  if (!result.ok) {return WALL_FAILURE_RE.test(result.error ?? '');}
  const data = result.data ?? '';
  return /登录墙|风控\/验证码|请登录|登录后查看|无法核对具体条目/.test(data)
    || /等待选择器 "[^"]+" 超时/.test(data)
    || /可读性正文很短/.test(data)
    || data.length < 200;
}

const INVALID_FETCH_ADVICE = '这堵墙已连续挡住多次取回，本次不再消耗抓取配额。'
  + '请立即换源（其他站点/搜索快照）或如实报不可核实；不要再用同一域名试别的工具，'
  + '也不要用频道定位、账号简介或常识猜测具体条目。已核实的部分事实照实写进答案，缺口如实标注。';

/**
 * 收束调用附带的指令。措辞只讲"现在该做什么"，不复述题目——题目就在窗口里。
 * 与 finalizing 那轮的指令同源，但这里出现在循环已结束后，不占用 maxTurns 额度。
 */
const SALVAGE_DIRECTIVE = '工具阶段已结束。现在直接用已核实的信息回答原题：给出你最有把握的答案并简述依据；'
  + '确实无法确定时，再交代已找到的证据和未解决之处。不要再请求工具。';

/** 调用签名（工具名 + 参数），作为重复登记簿的键。 */
function callKey(name: string, args: ToolCallArguments): string {
  return `${name}|${JSON.stringify(args)}`;
}

/** 结果指纹的输入：只取判别结果所需的字段（失败分支无 data，成功分支无 error）。 */
interface ResultFingerprintInput {
  readonly ok: boolean;
  readonly data?: string;
  readonly error?: string;
}

/** 结果指纹，用于区分"同一调用有新进展"与"原地打转"。 */
function resultFingerprint(result: ResultFingerprintInput): string {
  const text = result.ok ? result.data ?? '' : result.error ?? '';
  return createHash('sha256').update(`${result.ok ? 'ok' : 'err'}|${text}`).digest('hex').slice(0, 16);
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
  /** 工具产物含图片时紧随 tool 消息写回的 user 消息（tool 消息本身保持 wire 合法）。 */
  readonly extraMessage?: Message | undefined;
  readonly cancelled: boolean;
  readonly budget?: boolean;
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
type TurnGate = { readonly kind: 'out'; readonly budget?: boolean } | GoGate;

export class AgentLoop {
  private readonly llm: LLMProvider;
  private readonly session: Session;
  /** 公开只读：审计层据此算"本轮工具表"的体积与哈希（promptAudit），不持有可变状态。 */
  readonly tools: readonly Tool[];
  private readonly defaultMaxTurns: number;
  private readonly modelDefaults: ModelDefaults;
  private readonly freshTurns: number;
  private readonly toolProjection: ToolProjectionOptions | undefined;
  private readonly toolTimeoutMs: number;
  private readonly maxParallelTools: number;
  private readonly toolTimeoutCapMs: number;
  private readonly toolResultReserveMs: number;
  private readonly remainingWorkMs: (() => number) | undefined;
  private readonly finalAnswerCall: boolean;
  /** 重复调用登记簿：调用签名 → 上次结果指纹、连续相同次数、上次结果回来时刻与上次发起时刻。 */
  private readonly repeats = new Map<string, { fingerprint: string; count: number; finishedAt: number; startedAt: number }>();
  /** 同类无效抓取登记簿：host → 连续次数与上次回来时刻；同一域名跨工具累计（无 host 时退化为工具名）。 */
  private readonly invalidStreak = new Map<string, { count: number; finishedAt: number }>();

  constructor(options: AgentLoopOptions) {
    this.llm = options.llm;
    this.session = options.session;
    this.tools = options.tools ?? [];
    this.defaultMaxTurns = options.maxTurns;
    this.modelDefaults = options.modelDefaults ?? {};
    this.freshTurns = options.freshTurns;
    this.toolProjection = options.toolProjection;
    this.toolTimeoutMs = options.toolTimeoutMs;
    this.maxParallelTools = Math.max(1, Math.floor(options.maxParallelTools));
    this.toolTimeoutCapMs = options.toolTimeoutCapMs;
    this.remainingWorkMs = options.remainingWorkMs;
    this.toolResultReserveMs = options.toolResultReserveMs;
    this.finalAnswerCall = options.finalAnswerCall ?? true;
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
      if (gate.kind === 'out') {return this.finishOut(gate.budget === true, turn, ledger);}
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
    return this.finishExhausted(maxTurns, text, ledger, signal);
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
      if (gate.kind === 'out') {return this.finishOut(gate.budget === true, turn, ledger);}
      const began = Date.now();
      let text = '';
      let emitted = false; // 本轮是否已把增量推给消费者：推过就不能重试，否则屏幕上出现半截+重来一遍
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
            emitted = emitted || chunk.delta.length > 0;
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
          } else if (chunk.type === 'end' && chunk.finishReason !== undefined) {
            // 只在带 finishReason 的 end 上赋值：兼容端点可能在 [DONE] 时再发一个空 end，
            // 若无条件覆盖会把 length 截断等真实结束原因抹成 undefined。
            finishReason = chunk.finishReason;
          }
        }
      } catch (error: unknown) {
        const failed = this.modelFailure(error, gate, turn, maxTurns, signal, ledger, emitted);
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
    return this.finishExhausted(maxTurns, lastText, ledger, signal);
  }

  /**
   * 轮首那道共用的闸门。
   *
   * 收束窗的判据只在这里定义一次：轮次到顶，或剩余工作窗只剩预留量。两种情况下本轮起不再向模型提供工具。
   */
  private beginTurn(signal: AbortSignal | undefined, turn: number, maxTurns: number): TurnGate {
    if (aborted(signal)) {return { kind: 'out' };}
    if ((this.remainingWorkMs?.() ?? Infinity) <= 0) {return { kind: 'out', budget: true };}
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
    emitted = false,
  ): { readonly kind: 'retry' } | { readonly kind: 'result'; readonly result: AgentRunResult } {
    if (aborted(signal)) {return { kind: 'result', result: this.finishCancelled(turn, ledger) };}
    // 非收束窗的那次掐断来自 modelSignal 的工具边界超时：本轮还没产出，重试不重复计费答案。
    // 流式若已把增量推给消费者，重试会在屏幕上拼出"半截 + 重来一遍"，此时宁可如实收场。
    if (!gate.finalizing && aborted(gate.modelSignal) && turn < maxTurns && !emitted) {return { kind: 'retry' };}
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
    // 结束原因缺席是"不知道"，不是"正常结束"：与 cachedTokens 缺席不填零同一条认识论。
    // 正文照交（模型确实说完了），但收场原因如实记 unknown，审计不把它算成成功收束。
    const reason: AgentFinishReason = finishReason === undefined ? 'unknown' : 'stop';
    return { ...this.result(reason, text, turn, ledger), ...(finalizing ? { finalized: true } : {}) };
  }

  /** 本轮工具的回合：执行、入账，返回 undefined 表示继续下一轮，返回值即收场结论。 */
  private async toolRound(
    toolCalls: readonly ToolCall[], turn: number, gate: GoGate, signal: AbortSignal | undefined,
    ledger: LoopLedger, onEvent?: AgentEventHandler,
  ): Promise<AgentRunResult | undefined> {
    const batch = await this.runToolCalls(toolCalls, turn, gate.finalizing, onEvent, signal);
    ledger.toolCalls += batch.count;
    // 预算耗尽：runToolCalls 已给剩余调用补好预算回执，配对完整后按 budget 收场——
    // 不能与用户取消混为一谈（统计与退出码都按这个字段分流）。
    if (batch.budget) {return this.finishOut(true, turn, ledger);}
    // 外部取消：runToolCalls 已给剩余调用补好回执，配对完整后直接收场——没时间再问一次。
    if (batch.cancelled) {return this.finishCancelled(turn, ledger);}
    // 收束窗内工具一律被拒（finishToolWindow）：模型这轮仍想要工具，但预算已不许。
    // 此时它手里有证据却交不出结论，补一次无工具调用讨回；讨不到才按原样收场。
    if (gate.finalizing) {
      const salvaged = await this.salvageAnswer(turn, ledger, signal);
      // 收束窗失败是"被迫收场"，不是"用户取消"：借用 cancelled 会让统计把收束失败读成取消。
      // 独立原因 finalized_failed 把"预算到点 + 收束调用也失败"钉成一个可审计的收场形态。
      return salvaged === undefined
        ? this.result('finalized_failed', '', turn, ledger, '收束窗内工具被拒；收束调用也未取回答案')
        : this.result('stop', salvaged, turn, ledger, undefined, true);
    }
    return undefined;
  }

  /**
   * 轮次耗尽的收场：最后一条助手消息往往是"现在我来整理答案"这类意图句（带着工具调用），
   * 直接交出去等于用半截话冒充结论。补一次无工具调用讨回真答案，讨不到才照旧交出。
   *
   * 收束失败时把"讨不回"写进 error：收场原因仍是 max_turns（那是本轮的事实），
   * 但 error 如实记下收束调用没拿到结果——不把"缺席"读成"正常收场"。
   */
  private async finishExhausted(
    maxTurns: number, text: string, ledger: LoopLedger, signal: AbortSignal | undefined,
  ): Promise<AgentRunResult> {
    const salvaged = await this.salvageAnswer(maxTurns, ledger, signal);
    const salvagedOk = salvaged !== undefined;
    return this.result('max_turns', salvaged ?? text, maxTurns, ledger,
      salvagedOk ? undefined : '轮次耗尽；收束调用未取回答案（调用失败或仍要求工具）', salvagedOk);
  }

  /**
   * 收束调用：循环被迫收场后，补一次不带工具的模型调用，讨回一个真结论。
   *
   * 只在"已不可能自然收束"时发起：轮次耗尽、收束窗内工具被拒、或答案空。
   * 外部取消与工作窗耗尽不走这里——那两种情况已经没有时间再问一次，
   * 强行调用只会把已取消的运行拖成超时。
   *
   * 返回非空文本即采用它；失败（调用报错/仍为空/又要求工具）一律返回 undefined，
   * 由调用方照原样收场——收束是增益，不是一道可能反过来弄丢答案的关卡。
   */
  private async salvageAnswer(
    turn: number, ledger: LoopLedger, signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    if (!this.finalAnswerCall || aborted(signal)) {return undefined;}
    if ((this.remainingWorkMs?.() ?? Infinity) <= 0) {return undefined;}
    const plan = projectForModel(this.session.getHistory(), this.freshTurns, this.toolProjection);
    ledger.folded = plan.foldedIds;
    try {
      // 不传 tools：收束调用只能基于已有证据作答。signal 只用外部取消（不叠加收束窗），
      // 否则刚到收束窗就会被自己掐掉。
      const response = await this.llm.chat(
        [...plan.messages, createUserMessage(SALVAGE_DIRECTIVE)],
        this.chatOptions(signal, true),
      );
      this.tally(ledger, response.usage);
      const text = extractText(response.message).trim();
      // 又要求工具 = 模型没听懂指令：不能采纳（没工具可执行，回灌只会留悬空调用）。
      if (text === '' || (response.message.toolCalls ?? []).length > 0) {return undefined;}
      this.session.append(response.message);
      return text;
    } catch {
      return undefined;
    }
  }

  /** 本轮用量进账本（流式路径在 chunk 里直接入账，不走这里）。 */
  private tally(ledger: LoopLedger, usage: TokenUsage | undefined): void {
    if (usage !== undefined) {ledger.usage = addUsage(ledger.usage, usage);}
  }

  /** 收场结果的唯一拼装处：缺席字段不进对象。 */
  private result(
    finishReason: AgentFinishReason, text: string, turns: number, ledger: LoopLedger, error?: string, finalized = false,
  ): AgentRunResult {
    return {
      text, turns, finishReason, toolCallsCount: ledger.toolCalls,
      ...(ledger.usage !== undefined ? { usage: ledger.usage } : {}),
      ...(ledger.folded.length > 0 ? { folded: ledger.folded } : {}),
      ...(finalized ? { finalized: true } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  }

  /** Stop a search-phase model request at the tool boundary, not inside the reserved final turn. */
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
    // chars 是字符数（UTF-16 码元），不是字节：度量名如实反映量的本体。
    const resultEvent = (ok: boolean, chars: number, error?: string): void => {
      events.push({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok, chars, ...(error !== undefined ? { error } : {}) });
    };

    const remaining = this.remainingWorkMs?.() ?? Infinity;
    if (aborted(signal)) {return this.finishCancelledCall(call, turn);}
    if (remaining <= 0) {return this.finishBudgetCall(call, turn);}
    const toolRemaining = remaining - this.toolResultReserveMs;
    if (toolRemaining <= 0) {return this.finishToolWindow(call, turn);}
    const tool = this.tools.find((candidate) => candidate.name === call.name);
    if (tool === undefined) {
      // 回喂里提示模型改用可用工具，减少固执重试。
      const note = `Unknown tool "${call.name}". Available tools:${this.toolNames()}。请改用可用工具。`;
      resultEvent(false, note.length, '未知工具');
      return { message: createToolMessage(call.id, note, true), cancelled: false, events };
    }

    // 重复调用熔断：同一调用连续得到相同结果达上限即短路，不再消耗模型与后端额度。
    // 判据同时看调用签名与结果指纹，所以轮询一个正在变化的目标不算重复。
    const key = callKey(call.name, call.arguments);
    const memo = this.repeats.get(key);
    const now = Date.now();
    // 同类无效抓取熔断：按 host 跨工具计数，挡住"web-fetch 失败→web-render→platform-extract
    // 撞同一堵墙"的配额浪费；流程性失败（可继续翻页）不计入，因此不会被误杀。
    if (INVALID_FETCH_TOOLS.has(call.name)) {
      const wallKey = argumentHost(call.arguments) ?? call.name;
      const streak = this.invalidStreak.get(wallKey);
      if (streak !== undefined && streak.count >= INVALID_FETCH_LIMIT && now - streak.finishedAt <= REPEAT_IDLE_MS) {
        const note = `该域名（${wallKey}）${INVALID_FETCH_ADVICE}`;
        resultEvent(false, note.length, '同一域名反复不可达');
        return { message: createToolMessage(call.id, note, true), cancelled: false, events };
      }
    }
    if (memo !== undefined && now - memo.finishedAt <= REPEAT_IDLE_MS && memo.count >= REPEAT_LIMIT) {
      const note = `Tool "${call.name}" 已连续返回相同结果，本次不再执行。请换用不同的参数或方法，或直接用已核实的信息作答。`;
      resultEvent(false, note.length, '重复调用');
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
    this.recordRepeat(key, resultFingerprint(result), now, Date.now());
    this.recordInvalidFetch(call.name, call.arguments, result);
    if (result.ok) {
      resultEvent(true, result.data.length);
      const images = result.images;
      return {
        message: createToolMessage(call.id, result.data, false,
          result.source !== undefined ? { source: result.source } : undefined),
        ...(images !== undefined && images.length > 0
          ? { extraMessage: createToolImageMessage(call.id, images) }
          : {}),
        cancelled: false, events,
      };
    }
    const note = `Tool "${call.name}" failed:${result.error}。若反复失败，请改用其他方法或直接告知用户。`;
    resultEvent(false, result.error.length, result.error);
    return {
      message: createToolMessage(call.id, note, true,
        result.errorKind !== undefined ? { errorKind: result.errorKind } : undefined),
      cancelled: false, events,
    };
  }

  /**
   * 登记同类无效抓取：有效结果清账，墙类失败/无效内容按 host 连续累加（跨工具）。
   * 优先用工具自报的 `unreachable.host`（比参数解析更准），退而求其次才解析参数。
   */
  private recordInvalidFetch(name: string, args: ToolCallArguments, result: Awaited<ReturnType<Tool['execute']>>): void {
    if (!INVALID_FETCH_TOOLS.has(name)) {return;}
    const wallKey = (!result.ok && result.unreachable?.host) || argumentHost(args) || name;
    if (!isInvalidFetch(name, result)) {this.invalidStreak.delete(wallKey); return;}
    const prev = this.invalidStreak.get(wallKey);
    this.invalidStreak.set(wallKey, { count: (prev?.count ?? 0) + 1, finishedAt: Date.now() });
  }

  /** 登记一次结果：相同指纹累加计数，不同指纹重新计数；过期条目重置。 */
  private recordRepeat(key: string, fingerprint: string, startedAt: number, finishedAt: number): void {
    const memo = this.repeats.get(key);
    // 空闲间隔超过 TTL 才重置：工具自身耗时（finishedAt - startedAt）不参与判断，
    // 否则一个跑十分钟的慢工具永远累计不到阈值。
    const idle = memo === undefined ? Infinity : startedAt - memo.finishedAt;
    const count = memo !== undefined && idle <= REPEAT_IDLE_MS && memo.fingerprint === fingerprint
      ? memo.count + 1
      : 1;
    this.repeats.delete(key);
    this.repeats.set(key, { fingerprint, count, finishedAt, startedAt });
    while (this.repeats.size > REPEAT_MEMO_CAP) {
      const oldest = this.repeats.keys().next();
      if (oldest.done === true) {break;}
      this.repeats.delete(oldest.value);
    }
  }

  private finishToolWindow(call: ToolCall, turn: number): CallResult {
    const note = `Tool "${call.name}" 未交回结果：工具工作窗口结束。请立即用已核实的信息作答，不再调用工具；如有未完成项请说明。`;
    return {
      message: createToolMessage(call.id, note, true), cancelled: false,
      events: [{ type: 'tool-result', turn, name: call.name, ms: 0, ok: false, chars: note.length, error: '工具窗口结束' }],
    };
  }

  /** 取消档的统一文案：只含工具名，零时钟零随机——与 stub 同守确定性纪律。 */
  private finishCancelledCall(call: ToolCall, turn: number): CallResult {
    const note = `Tool "${call.name}" was cancelled by the user; no result was produced.`;
    return {
      message: createToolMessage(call.id, note, true), cancelled: true,
      events: [{ type: 'tool-start', turn, name: call.name, args: {} }, { type: 'tool-result', turn, name: call.name, ms: 0, ok: false, chars: note.length, error: '已取消' }],
    };
  }

  /** 工作预算耗尽的回执：与用户取消同形配对，但记账口径不同（budget 而非 cancelled）。 */
  private finishBudgetCall(call: ToolCall, turn: number): CallResult {
    const note = `Tool "${call.name}" 未执行：本轮工作预算已用尽。请基于已取得的信息作答。`;
    return {
      message: createToolMessage(call.id, note, true), cancelled: true, budget: true,
      events: [{ type: 'tool-start', turn, name: call.name, args: {} }, { type: 'tool-result', turn, name: call.name, ms: 0, ok: false, chars: note.length, error: '工作预算已用尽' }],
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
  ): Promise<{ count: number; cancelled: boolean; budget: boolean }> {
    const results: CallResult[] = new Array(toolCalls.length);
    let budgetFlagged = false;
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
      const result = results[index] ?? (cancelled ? (budgetFlagged ? this.finishBudgetCall(call, turn) : this.finishCancelledCall(call, turn)) : undefined);
      if (result === undefined) {continue;}
      for (const event of result.events) {onEvent?.(event);}
      this.session.append(result.message);
      if (result.extraMessage !== undefined) {this.session.append(result.extraMessage);}
      if (result.cancelled) {cancelled = true;}
      if (result.budget === true) {budgetFlagged = true;}
      count += 1;
    }
    return { count, cancelled, budget: budgetFlagged };
  }

  private finishCancelled(turn: number, ledger: LoopLedger): AgentRunResult {
    return { ...this.result('cancelled', '', turn, ledger), error: '已取消' };
  }

  /** 轮首停下的两种原因分开记账：用户取消 vs 工作时间预算耗尽。 */
  private finishOut(budget: boolean, turn: number, ledger: LoopLedger): AgentRunResult {
    return budget
      ? { ...this.result('budget', '', turn, ledger), error: '工作预算已用尽' }
      : this.finishCancelled(turn, ledger);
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
