/**
 * Pure helpers mapping loop events onto session messages.
 *
 * Contract: every helper returns a normalised {@link Message} built through
 * `createMessage`, so optional fields are only attached when defined and no
 * `undefined` ever lands in a message.
 */

import type { Message, ToolCall, ToolResultPart } from '../../types/index.js';
import { createMessage } from '../../implementations/session/index.js';

/** Text parts of a message joined together; tool-related parts are ignored. */
export function extractText(message: Message): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

/** Builds the `user` message for the first turn of a run. */
export function createUserMessage(input: string): Message {
  return createMessage({ role: 'user', content: input });
}

/** Builds a `tool` message carrying the outcome of a tool call. */
export function createToolMessage(toolCallId: string, content: string, isError: boolean): Message {
  const part: ToolResultPart = { type: 'tool_result', toolCallId, content, isError };

  return createMessage({ role: 'tool', content: [part], toolCallId });
}

/** Builds an `assistant` message carrying final text and optional tool calls. */
export function createAssistantMessage(text: string, toolCalls?: readonly ToolCall[]): Message {
  return createMessage({
    role: 'assistant',
    content: text,
    ...(toolCalls !== undefined ? { toolCalls } : {}),
  });
}

