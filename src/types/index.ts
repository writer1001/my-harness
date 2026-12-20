/**
 * Public type surface of the harness.
 *
 * Contract: consumers import every shared type from here, never from the
 * individual files, so internal file layout can change without breaking
 * downstream code.
 */

export type {
  ImageDataPart,
  ImageUrl,
  ImageUrlPart,
  Message,
  MessageContent,
  MessagePart,
  MessageRole,
  TextPart,
  TokenUsage,
  ToolCall,
  ToolCallArguments,
  ToolResultPart,
} from './message.js';

export type { ImageAttachment, JSONSchema, Tool, ToolContext, ToolResult, ToolConcurrency, ToolErrorKind, ToolResultSource, UnreachableSignal } from './tool.js';

export type { ChatOptions, ChatResponse, LLMProvider, StreamChunk } from './llm.js';

export type { ContextConfig } from './context.js';

export type { RobotsPolicyMode } from './crawl.js';

export type { CacheConfig } from './cache.js';

export type { CompactionEvent, SummaryKind } from './compaction.js';

export type { SearchBackendName } from './search.js';
