/**
 * agent-loop.ts —— 编排引擎（思考 → 行动 → 观察）
 *
 * 一句话职责：把一次用户输入，驱动到「模型给出不含工具调用的最终回答」为止。
 * 只依赖三个接口（LLMProvider / Session / Tool）。上下文压缩不在此层。
 */
import type { ChatOptions, ChatResponse, LLMProvider, Message, Tool, ToolCall, TokenUsage } from '../../types/index.js';
import type { Session } from '../../implementations/session/index.js';
import { createAssistantMessage, createToolMessage, createUserMessage, extractText } from './messages.js';
import { diag } from '../../utils/logger.js';
import { parseToolArguments } from '../../utils/arguments.js';
import { addUsage } from '../../utils/usage.js';

export interface ModelDefaults {
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
}

export interface AgentLoopOptions {
  readonly llm: LLMProvider;
  readonly session: Session;
  readonly tools?: readonly Tool[];
  readonly maxTurns: number;             // 必填：由装配层从 config.defaults 传入
  readonly modelDefaults?: ModelDefaults;
}

export type AgentFinishReason = 'stop' | 'max_turns' | 'error';

export interface AgentRunResult {
  readonly text: string;
  readonly turns: number;
  readonly finishReason: AgentFinishReason;
  readonly error?: string;
  readonly usage?: TokenUsage;
  readonly toolCallsCount: number;
}

export class AgentLoop {
  private readonly llm: LLMProvider;
  private readonly session: Session;
  private readonly tools: readonly Tool[];
  private readonly defaultMaxTurns: number;
  private readonly modelDefaults: ModelDefaults;

  constructor(options: AgentLoopOptions) {
    this.llm = options.llm;
    this.session = options.session;
    this.tools = options.tools ?? [];
    this.defaultMaxTurns = options.maxTurns;
    this.modelDefaults = options.modelDefaults ?? {};
  }

  async run(userInput: string, maxTurns: number = this.defaultMaxTurns): Promise<AgentRunResult> {
    this.session.append(createUserMessage(userInput));
    let text = '';
    let usageTotal: TokenUsage | undefined;
    let toolCallsCount = 0;

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      diag('agent', `turn ${turn}：调用模型`);
      let response: ChatResponse;

      try {
        response = await this.llm.chat(this.session.getHistory(), this.chatOptions());
      } catch (error: unknown) {
        return {
          text: '', turns: turn, finishReason: 'error',
          error: error instanceof Error ? error.message : String(error),
          toolCallsCount,
          ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
        };
      }
      if (response.usage !== undefined) {
        usageTotal = addUsage(usageTotal, response.usage);
      }

      const assistantMessage = response.message;
      this.session.append(assistantMessage);
      text = extractText(assistantMessage);

      const toolCalls = assistantMessage.toolCalls ?? [];

      if (toolCalls.length === 0) {
        if (response.finishReason === 'length' && text.length === 0) {
          throw new Error('Model output truncated by length limit');
        }
        return {
          text, turns: turn, finishReason: 'stop',
          toolCallsCount,
          ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
        };
      }

      for (const call of toolCalls) {
        this.session.append(await this.executeToolCall(call));
        toolCallsCount += 1;
      }
    }
    return {
      text, turns: maxTurns, finishReason: 'max_turns',
      toolCallsCount,
      ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
    };
  }

  async runStream(
    userInput: string,
    onText: (delta: string) => void = () => {},
    maxTurns: number = this.defaultMaxTurns,
  ): Promise<AgentRunResult> {
    this.session.append(createUserMessage(userInput));

    let lastText = '';
    let usageTotal: TokenUsage | undefined;
    let toolCallsCount = 0;

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      let text = '';
      let finishReason: string | undefined;
      const pending = new Map<number, { id: string; name: string; argumentsRaw: string }>();

      try {
        const stream = this.llm.chatStream(this.session.getHistory(), this.chatOptions());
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
            usageTotal = addUsage(usageTotal, chunk.usage);
          } else if (chunk.type === 'end') {finishReason = chunk.finishReason;}
        }
      } catch (error: unknown) {
        return {
          text: '', turns: turn, finishReason: 'error',
          error: error instanceof Error ? error.message : String(error),
          toolCallsCount,
          ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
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

      if (toolCalls.length === 0) {
        if (finishReason === 'length' && text.length === 0) {
          throw new Error('Model output truncated by length limit');
        }
        return {
          text, turns: turn, finishReason: 'stop',
          toolCallsCount,
          ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
        };
      }
      for (const call of toolCalls) {
        this.session.append(await this.executeToolCall(call));
        toolCallsCount += 1;
      }
    }
    return {
      text: lastText, turns: maxTurns, finishReason: 'max_turns',
      toolCallsCount,
      ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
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

  private async executeToolCall(call: ToolCall): Promise<Message> {
    const tool = this.tools.find((candidate) => candidate.name === call.name);

    if (tool === undefined) {
      diag('tool', `未知工具 ${call.name}`);
      // 回喂里提示模型改用可用工具，减少固执重试。
      return createToolMessage(call.id, `Unknown tool "${call.name}". Available tools:${this.toolNames()}。请改用可用工具。`, true);
    }

    try {
      const result = await tool.execute(call.arguments, { sessionId: this.session.id });
      diag('tool', result.ok ? `✓ ${call.name}` : `✗ ${call.name}：${result.error}`);
      // 失败回喂附加停止重试提示，作为「止损」的文案级缓解。
      return result.ok
        ? createToolMessage(call.id, result.data, false)
        : createToolMessage(call.id, `Tool "${call.name}" failed:${result.error}。若反复失败，请改用其他方法或直接告知用户。`, true);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      diag('tool', `${call.name} 抛错：${reason}`);
      return createToolMessage(call.id, `Tool "${call.name}" threw:${reason}。请改用其他方法或直接告知用户。`, true);
    }
  }

  private toolNames(): string {return this.tools.map((tool) => tool.name).join(', ') || 'none';}
}
