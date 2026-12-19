/**
 * messages.ts —— 把循环事件投影成消息
 *
 * 循环内部发生的文本、工具调用、工具结果，统一经消息工厂规范化成 Message 再进
 * 窗口：可选字段只在有值时才进对象，消息里不会出现值为 undefined 的字段。
 * 这条约定是报文层与测试都依赖的，工厂保证了它结构上不可能被绕过。
 */

import type { Message, MessageContent, ToolCall, ToolErrorKind, ToolResultPart, ToolResultSource } from '../../types/index.js';
import { createMessage } from '../../implementations/session/index.js';

/** 取出消息里的全部文本片段并拼接；工具相关片段忽略（只关心可读正文）。 */
export function extractText(message: Message): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

/** 构造一次 run 开头的 user 消息。 */
export function createUserMessage(input: string | MessageContent): Message {
  return createMessage({ role: 'user', content: input });
}

/** 构造 tool 消息：携带一次工具调用的结果，靠 toolCallId 回链到该次调用。 */
export function createToolMessage(
  toolCallId: string, content: string, isError: boolean,
  audit?: { readonly errorKind?: ToolErrorKind; readonly source?: ToolResultSource },
): Message {
  const part: ToolResultPart = {
    type: 'tool_result', toolCallId, content, isError,
    ...(audit?.errorKind !== undefined ? { errorKind: audit.errorKind } : {}),
    ...(audit?.source !== undefined ? { source: audit.source } : {}),
  };

  return createMessage({ role: 'tool', content: [part], toolCallId });
}

/** 构造 assistant 消息：最终文本，外加可选的工具调用列表。 */
export function createAssistantMessage(text: string, toolCalls?: readonly ToolCall[]): Message {
  return createMessage({
    role: 'assistant',
    content: text,
    ...(toolCalls !== undefined ? { toolCalls } : {}),
  });
}
