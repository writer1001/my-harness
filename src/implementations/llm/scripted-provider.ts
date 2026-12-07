/**
 * scripted-provider.ts —— 不联网的假后端
 *
 * 按预先排好的 assistant 消息序列逐次返回，让整条循环流程不碰 API、不需要凭据
 * 就能跑完。脚本来源有两种：测试手写，或从历史记录提取后回放。序列耗尽后重复
 * 最后一条，循环不会因无脚本可用而异常退出。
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
