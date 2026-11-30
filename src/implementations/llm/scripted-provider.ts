/**
 * scripted-provider.ts —— 脚本驱动的 LLMProvider（mock / replay 共用）
 *
 * 不连 API、不联网：按预先排好的 assistant 消息序列逐次返回，用于离线跑
 * agent-loop 流程。数据来源有两种：
 *   mock   —— 手写脚本（buildAssistantMessage / buildToolCall 构造）；
 *   replay —— 从 trace 提取的 assistant 序列（trace/reader 的 extractAssistantTurns）。
 * 脚本耗尽后重复最后一条，保证循环不会因「无脚本可用」而异常退出。
 */
import { randomUUID } from 'node:crypto';
import type { ChatOptions, ChatResponse, LLMProvider, Message, StreamChunk, ToolCall } from '../../types/index.js';

export class ScriptedLLMProvider implements LLMProvider {
  readonly model: string;
  private index = 0;
  private readonly script: readonly Message[];

  constructor(model: string, script: readonly Message[]) {
    if (script.length === 0) {
      throw new Error('ScriptedLLMProvider: 脚本不能为空');
    }
    this.model = model;
    this.script = script;
  }

  async chat(_history: readonly Message[], _options: ChatOptions = {}): Promise<ChatResponse> {
    const message = this.next();
    return {
      message,
      finishReason: hasToolCalls(message) ? 'tool_calls' : 'stop',
    };
  }

  async *chatStream(
    _history: readonly Message[],
    _options: ChatOptions = {},
  ): AsyncGenerator<StreamChunk, void, undefined> {
    const message = this.next();
    const text = textOfMessage(message);
    if (text !== '') {
      yield { type: 'text-delta', delta: text };
    }

    let toolIndex = 0;
    for (const call of message.toolCalls ?? []) {
      yield {
        type: 'tool-call-delta',
        index: toolIndex,
        id: call.id,
        name: call.name,
        argumentsDelta: JSON.stringify(call.arguments),
      };
      toolIndex += 1;
    }

    yield { type: 'end', finishReason: hasToolCalls(message) ? 'tool_calls' : 'stop' };
  }

  /** 取脚本下一条；耗尽后重复最后一条。 */
  private next(): Message {
    const index = Math.min(this.index, this.script.length - 1);
    this.index += 1;
    const message = this.script[index];
    if (message === undefined) {
      throw new Error('ScriptedLLMProvider: 脚本下标越界');
    }
    return message;
  }
}

/** 便捷构造脚本里的一条 assistant 消息（纯文本 + 可选工具调用）。 */
export function buildAssistantMessage(text: string, toolCalls?: readonly ToolCall[]): Message {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text }],
    createdAt: Date.now(),
    ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

/** 便捷构造一次工具调用。 */
export function buildToolCall(name: string, args: Readonly<Record<string, unknown>>, id?: string): ToolCall {
  return { id: id ?? randomUUID(), name, arguments: args };
}

function hasToolCalls(message: Message): boolean {
  return message.toolCalls !== undefined && message.toolCalls.length > 0;
}

function textOfMessage(message: Message): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}
