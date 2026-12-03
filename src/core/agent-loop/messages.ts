/**
 * 把编排循环里发生的事件，投影成 Session 用的规范化 Message。
 *
 * 约定：所有构造都经 `createMessage`，保证可选字段只在「确实有值」时才落，
 * 消息对象里不会出现值为 undefined 的字段。
 */

import type { Message, ToolCall, ToolResultPart } from '../../types/index.js';
import { createMessage } from '../../implementations/session/index.js';

/** 取出消息里的全部文本片段并拼接；工具相关片段忽略（只关心可读正文）。 */
export function extractText(message: Message): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

/** 构造一次 run 开头的 user 消息。 */
export function createUserMessage(input: string): Message {
  return createMessage({ role: 'user', content: input });
}

/** 构造 tool 消息：携带一次工具调用的结果，靠 toolCallId 回链到该次调用。 */
export function createToolMessage(toolCallId: string, content: string, isError: boolean): Message {
  const part: ToolResultPart = { type: 'tool_result', toolCallId, content, isError };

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
