/**
 * 大语言模型提供商（LLM Provider）抽象层。
 *
 * Provider 是唯一知道厂商 HTTP API 细节的地方。Agent 循环仅依赖此接口，
 * 因此更换模型（兼容 OpenAI 的、本地的、Mock 的）永远不需要修改循环本身。
 */

import type { Message, TokenUsage } from './message.js';
import type { Tool } from './tool.js';

/**
 * 阻塞式调用和流式调用共用的选项。
 * temperature / topP / maxTokens 是领域命名；provider 在发请求时再翻译成
 * 厂商的蛇形 wire 字段（temperature / top_p / max_tokens）。
 */
export interface ChatOptions {
  /** 采样温度（控制随机性）。 */
  readonly temperature?: number;
  /** 核采样概率阈值：只保留累积概率达到该值的高概率 token。 */
  readonly topP?: number;
  /** 生成 Token 的上限。 */
  readonly maxTokens?: number;
  /** 本轮对话中允许模型调用的工具列表。 */
  readonly tools?: readonly Tool[];
  /** 当调用方 Ctrl+C，触发该信号，底层 fetch 请求立刻停止。 */
  readonly signal?: AbortSignal;
}

/** 一个完整组装好的、非流式的补全结果。 */
export interface ChatResponse {
  /** 模型生成的 assistant 消息。 */
  readonly message: Message;
  /** Token 用量统计（当 provider 提供时）。 */
  readonly usage?: TokenUsage;
  /** 提供商特定的结束原因，例如 `"stop"` 或 `"tool_calls"`。 */
  readonly finishReason?: string;
}

/**
 * {@link LLMProvider#chatStream} 发出的一个增量碎片（chunk）。
 *
 * 碎片在增量内是累积的：文本增量必须由消费者拼接；
 * 工具调用增量在收到最终的 `{ type: 'end' }` 碎片之前，必须按 `index` 重新组装。
 */
export type StreamChunk =
  | { readonly type: 'text-delta'; readonly delta: string }
  | {
      readonly type: 'tool-call-delta';
      /** 工具调用在模型输出中的位置（索引）。 */
      readonly index: number;
      /** 工具调用 id，通常仅在某个调用的第一个增量中出现。 */
      readonly id?: string;
      /** 工具名称，通常仅在某个调用的第一个增量中出现。 */
      readonly name?: string;
      /** 部分 JSON 参数片段。 */
      readonly argumentsDelta: string;
    }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  | { readonly type: 'end'; readonly finishReason?: string };

/**
 * 具备对话能力的模型后端。
 *
 * 契约：
 * - `chat` 在完整的 assistant 消息组装完毕后 resolve（返回结果）。
 * - `chatStream` 产出 {@link StreamChunk}，除非抛出异常或信号中止，否则总是以
 *   `{ type: 'end' }` 碎片终止。
 * - 这两个方法都不会修改传入的历史记录；持久化是 {@link Session} 的职责。
 */
export interface LLMProvider {
  /** 底层模型的标识符，用于日志和元数据。 */
  readonly model: string;
  /** 发送历史记录并等待一条完整的 assistant 消息。 */
  chat(history: readonly Message[], options?: ChatOptions): Promise<ChatResponse>;
  /** 发送历史记录并流式产出增量碎片。 */
  chatStream(history: readonly Message[], options?: ChatOptions): AsyncGenerator<StreamChunk, void, undefined>;
}
