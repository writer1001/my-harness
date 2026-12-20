/**
 * 全框架共享的消息模型。
 *
 * Message 是上下文的最小单元：循环向模型收发的一切都是它的某种角色。它与厂商无关，
 * 各家报文的差异由后端适配层消化。多模态是预留能力——一条消息可以携带文本、图片、
 * 工具调用片段的任意组合，工具结果以 tool 角色写回对话。
 */
import type { ToolErrorKind, ToolResultSource } from './tool.js';

/**
 * 框架能够理解的消息角色。
 *
 * - `system`    — 塑造模型行为的高层级指令，由 main.ts 注入。
 * - `user`      — 来自终端用户（或 CLI 入口点）的输入。
 * - `assistant` — 模型的输出，可能包含推理过程或工具调用。
 * - `tool`      — 执行模型请求的 {@link ToolCall} 后产生的结果。
 */
export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

/** 纯文本内容片段。 */
export interface TextPart {
  readonly type: 'text';
  readonly text: string;
}

/** 图像引用的定位信息：远程 URL 与可选的细节档位。 */
export interface ImageUrl {
  readonly url: string;
  /** 转发给支持该特性的提供商的可选提示（例如 "auto"、"low"、"high"）。 */
  readonly detail?: string;
}

/**
 * 通过 URL 引用的远程图像内容片段。
 * 有意暂不建模内联的 base64 载荷；因为 {@link MessageContent} 是一个封闭的联合类型，
 * 并且总是通过 {@link MessagePart} 的 `type` 判别器进行类型收窄，
 * 所以它们可以在之后作为可辨识变体加入，而不会破坏现有的消费者。
 */
export interface ImageUrlPart {
  readonly type: 'image_url';
  readonly imageUrl: ImageUrl;
}

/**
 * 内联 base64 图像：工具产物（本地下载的图片、页面截图）转成模型可读的图片消息。
 * 与 {@link ImageUrlPart} 并存——远程 URL 留给题面图链，本地产物必须内联，
 * 因为模型服务端无法访问运行机的本地文件。
 */
export interface ImageDataPart {
  readonly type: 'image_data';
  /** MIME 类型，如 image/png、image/jpeg。 */
  readonly mediaType: string;
  /** 不含 data: 前缀的 base64 载荷。 */
  readonly data: string;
}

/** 模型为单次工具调用生成的参数，以原始 JSON 形式表示。 */
export type ToolCallArguments = Readonly<Record<string, unknown>>;

/** 模型请求的单次工具调用。 */
export interface ToolCall {
  /** 提供商分配的标识符，在与匹配的工具结果一起后原样回传。 */
  readonly id: string;
  /** 必须被执行的 {@link Tool} 的名称。 */
  readonly name: string;
  /** 解析后的参数；其形状由工具自身进行校验。 */
  readonly arguments: ToolCallArguments;
}

/** 执行 {@link ToolCall} 的输出，被发送回模型。 */
export interface ToolResultPart {
  readonly type: 'tool_result';
  /** 此结果所回应的 {@link ToolCall} 的标识符。 */
  readonly toolCallId: string;
  /** 序列化后的结果载荷（JSON 字符串或纯文本）。 */
  readonly content: string;
  /** 当工具执行失败时为 `true`；让模型能够自我恢复而不是中止整个流程。 */
  readonly isError: boolean;
  /** 失败类别（工具给了才带）：随 trace 落盘，审计按它聚合失败模式。 */
  readonly errorKind?: ToolErrorKind;
  /** 成功来源（工具给了才带）：随 trace 落盘，审计据此区分新抓与缓存。 */
  readonly source?: ToolResultSource;
}

/** 一条消息能够携带的任意内容片段。 */
export type MessagePart = TextPart | ImageUrlPart | ImageDataPart | ToolResultPart;

/**
 * 消息的内容：始终是片段组成的数组。
 * 规范化在构建时由 `createMessage` 强制执行，它会将裸 `string` 转换为单个 {@link TextPart}。
 * 保持存储形状统一，意味着到达 {@link LLMProvider} 的所有内容都是数组，
 * 且消费者永远不需要写 `typeof content === 'string'` 这样的类型守卫。
 */
export type MessageContent = readonly MessagePart[];

/** 提供商为单次补全（completion）报告的用量统计。 */
export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  /**
   * 命中提示缓存的输入 token 数，是 promptTokens 的子集而非额外计费。
   * 用于衡量前缀缓存是否奏效；厂商不报告该值时缺席，绝不伪造 0。
   * 各家口径：OpenAI/DeepSeek 是 prompt_tokens_details.cached_tokens 或
   * prompt_cache_hit_tokens，Anthropic 是 cache_read_input_tokens，Gemini 是
   * cachedContentTokenCount；缓存写入（Anthropic cache_creation）不计入这里。
   */
  readonly cachedTokens?: number;
  /**
   * 写入提示缓存的输入 token 数（Anthropic `cache_creation_input_tokens`）。
   * 显式缓存断点要付写入溢价，它不是命中数的子集、也不是免费的一次性动作；
   * 与 cachedTokens 一起才能评估缓存断点的收益；命中率低时额外开销会超过收益。
   * 只有需要显式断点的方言上报，其余厂商不报就缺席，绝不伪造 0。
   */
  readonly cacheCreationTokens?: number;
}

/**
 * 对话中的单轮消息。
 * 契约：消息是不可变的值对象。历史记录的修改只能通过 {@link Session} 抽象进行，
 * 绝不允许就地修改。
 */
export interface Message {
  /** 用于追踪和去重的稳定标识符。 */
  readonly id: string;
  /** 此消息的作者；驱动针对特定提供商的序列化逻辑。 */
  readonly role: MessageRole;
  /** 文本、多模态片段、工具调用或工具结果。 */
  readonly content: MessageContent;
  /** 创建时间戳（Unix 纪元毫秒数）。 */
  readonly createdAt: number;
  /** 当模型请求工具时，设置在 `assistant` 消息上。 */
  readonly toolCalls?: readonly ToolCall[];
  /** 设置在 `tool` 消息上，用于将结果链接回它的请求。 */
  readonly toolCallId?: string;
  /** 可选的非结构化元数据（模型名、延迟、结束原因等）。 */
  readonly metadata?: Readonly<Record<string, unknown>>;
}
