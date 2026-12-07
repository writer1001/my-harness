/**
 * agent-loop.ts —— 循环编排：思考、行动、观察
 *
 * 一次运行把用户输入驱动到模型给出不含工具调用的最终回答为止。它只认三个注入
 * 契约：模型能对话、窗口能追加、工具能执行；对面是哪家后端、装了哪些工具由装配层
 * 决定。上下文压缩发生在循环开始之前，也不归这里。
 *
 * 本层一行流都不写。每轮每工具的结构化事实——耗时、token、参数、结果体量、成败
 * ——经 onEvent 回调交给呈现适配器，终端与网页面板因此共用同一个循环。
 */
import type {
  ChatOptions, ChatResponse, LLMProvider, Message, Tool, ToolCall, ToolCallArguments, TokenUsage,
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
}

export type AgentFinishReason = 'stop' | 'max_turns' | 'error';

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

export class AgentLoop {
  private readonly llm: LLMProvider;
  private readonly session: Session;
  private readonly tools: readonly Tool[];
  private readonly defaultMaxTurns: number;
  private readonly modelDefaults: ModelDefaults;
  private readonly freshTurns: number;

  constructor(options: AgentLoopOptions) {
    this.llm = options.llm;
    this.session = options.session;
    this.tools = options.tools ?? [];
    this.defaultMaxTurns = options.maxTurns;
    this.modelDefaults = options.modelDefaults ?? {};
    this.freshTurns = options.freshTurns ?? 0;
  }

  async run(
    userInput: string,
    maxTurns: number = this.defaultMaxTurns,
    onEvent?: AgentEventHandler,
  ): Promise<AgentRunResult> {
    this.session.append(createUserMessage(userInput));
    let text = '';
    let usageTotal: TokenUsage | undefined;
    let toolCallsCount = 0;
    let lastFoldedIds: readonly string[] = [];

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      const llmStart = Date.now();
      let response: ChatResponse;
      // 发送前投影：旧工具结果折叠为 stub；id 清单持续覆盖，留下的即末次发送所见。
      const plan = projectForModel(this.session.getHistory(), this.freshTurns);
      lastFoldedIds = plan.foldedIds;

      try {
        response = await this.llm.chat(plan.messages, this.chatOptions());
      } catch (error: unknown) {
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

      for (const call of toolCalls) {
        const message = await this.executeToolCall(call, turn, onEvent);
        this.session.append(message);
        toolCallsCount += 1;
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
    userInput: string,
    onText: (delta: string) => void = () => {},
    maxTurns: number = this.defaultMaxTurns,
    onEvent?: AgentEventHandler,
  ): Promise<AgentRunResult> {
    this.session.append(createUserMessage(userInput));

    let lastText = '';
    let usageTotal: TokenUsage | undefined;
    let toolCallsCount = 0;
    let lastFoldedIds: readonly string[] = [];

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      const llmStart = Date.now();
      let text = '';
      let finishReason: string | undefined;
      let turnUsage: TokenUsage | undefined;
      const pending = new Map<number, { id: string; name: string; argumentsRaw: string }>();
      // 发送前投影（与 run 同机制）：旧工具结果折叠为 stub。
      const plan = projectForModel(this.session.getHistory(), this.freshTurns);
      lastFoldedIds = plan.foldedIds;

      try {
        const stream = this.llm.chatStream(plan.messages, this.chatOptions());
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
      for (const call of toolCalls) {
        const message = await this.executeToolCall(call, turn, onEvent);
        this.session.append(message);
        toolCallsCount += 1;
      }
    }
    return {
      text: lastText, turns: maxTurns, finishReason: 'max_turns',
      toolCallsCount,
      ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
      ...(lastFoldedIds.length > 0 ? { folded: lastFoldedIds } : {}),
    };
  }

  private chatOptions(): ChatOptions {
    return {
      ...(this.tools.length > 0 ? { tools: this.tools } : {}),
      ...(this.modelDefaults.temperature !== undefined ? { temperature: this.modelDefaults.temperature } : {}),
      ...(this.modelDefaults.topP !== undefined ? { topP: this.modelDefaults.topP } : {}),
      ...(this.modelDefaults.maxTokens !== undefined ? { maxTokens: this.modelDefaults.maxTokens } : {}),
    };
  }

  private async executeToolCall(call: ToolCall, turn: number, onEvent?: AgentEventHandler): Promise<Message> {
    const tool = this.tools.find((candidate) => candidate.name === call.name);
    const start = Date.now();
    onEvent?.({ type: 'tool-start', turn, name: call.name, args: call.arguments });

    if (tool === undefined) {
      // 回喂里提示模型改用可用工具，减少固执重试。
      const note = `Unknown tool "${call.name}". Available tools:${this.toolNames()}。请改用可用工具。`;
      onEvent?.({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok: false, bytes: note.length, error: '未知工具' });
      return createToolMessage(call.id, note, true);
    }

    try {
      const result = await tool.execute(call.arguments, { sessionId: this.session.id });
      // 失败回喂时附一句"停止重试"的提示，做文案级的止损。
      if (result.ok) {
        onEvent?.({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok: true, bytes: result.data.length });
        return createToolMessage(call.id, result.data, false);
      }
      const note = `Tool "${call.name}" failed:${result.error}。若反复失败，请改用其他方法或直接告知用户。`;
      onEvent?.({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok: false, bytes: result.error.length, error: result.error });
      return createToolMessage(call.id, note, true);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      const note = `Tool "${call.name}" threw:${reason}。请改用其他方法或直接告知用户。`;
      onEvent?.({ type: 'tool-result', turn, name: call.name, ms: Date.now() - start, ok: false, bytes: reason.length, error: reason });
      return createToolMessage(call.id, note, true);
    }
  }

  private toolNames(): string {return this.tools.map((tool) => tool.name).join(', ') || 'none';}
}
