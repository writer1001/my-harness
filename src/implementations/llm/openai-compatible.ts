/**
 * openai-compatible.ts —— OpenAI 风格后端的公共基类
 *
 * 各兼容后端共用同一个会话端点，报文翻译、流式解析、响应校验完全一致，差异只剩
 * 默认地址与模型名。所以通用逻辑全部收进这个基类，具体后端只声明自己的默认值；
 * 新接一家是继承，不是复制收发代码。
 */
import { randomUUID } from 'node:crypto';
import { endpointUrl } from './endpoint.js';
import { fetchWithRetry } from './retry.js';
import { z } from 'zod';
import { parseToolArguments } from '../../utils/arguments.js';
import type {
  ChatOptions,
  ChatResponse,
  LLMProvider,
  Message,
  StreamChunk,
  Tool,
  ToolCall,
  TokenUsage,
} from '../../types/index.js';

/** 额外重试次数的缺省值：两次足够跨过一次网关重启，又不至于把预算耗在必然失败的请求上。 */
const DEFAULT_MAX_RETRIES = 2;

/**
 * usage 的公共字段：三家 OpenAI 风格方言都给 prompt/completion/total；
 * 缓存命中字段各家不一，统一在这里宽容收集，转成领域 TokenUsage.cachedTokens。
 * - OpenAI / DeepSeek 新版：prompt_tokens_details.cached_tokens
 * - DeepSeek 经典：prompt_cache_hit_tokens（命中）与 prompt_cache_miss_tokens（未命中）
 * 两者皆无即缺席，不伪造 0。
 */
const openAiUsageSchema = z.object({
  prompt_tokens: z.number(),
  completion_tokens: z.number(),
  total_tokens: z.number(),
  prompt_tokens_details: z.object({ cached_tokens: z.number().optional() }).optional(),
  prompt_cache_hit_tokens: z.number().optional(),
});

/** 阻塞式响应的 Zod schema（一次拿全结果）。 */
const completionsResponseSchema = z.object({
  choices: z.array(
    z.object({
      message: z.object({
        content: z.string().nullable().optional(),   // 调工具时正文常为 null
        tool_calls: z.array(
          z.object({
            id: z.string(),
            function: z.object({ name: z.string(), arguments: z.string() }),
          }),
        ).nullable().optional(),
      }),
      finish_reason: z.string().nullable().optional(),
    }),
  ),
  usage: openAiUsageSchema.optional(),
});

/**
 * 流式响应里单个 data 行的 schema。与阻塞式的区别：一行只是增量，
 * 且用量统计在早期行里可能整个缺席。
 */
const streamChunkSchema = z.object({
  choices: z.array(
    z.object({
      delta: z.object({
        content: z.string().nullable().optional(),
        tool_calls: z.array(
          z.object({
            index: z.number(),        // 多个工具调用靠它归属
            id: z.string().optional(),
            function: z.object({
              name: z.string().optional(),
              arguments: z.string().optional(),
            }).optional(),
          }),
        ).optional(),
      }).optional(),
      finish_reason: z.string().nullable().optional(),
    }),
  ),
  usage: openAiUsageSchema.nullable().optional(),
});

export interface OpenAICompatibleOptions {
  readonly name: string;           // 后端标识，用于错误消息
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl: string;
  /** 该模型能否看图；false 时图片降级为文字占位，避免被 400 拒绘。装配层由 config 解析后传入。 */
  readonly supportsVision: boolean;
  readonly fetchImpl?: typeof fetch; // 测试可注入 mock
  /** 额外重试次数（缺省 2）：网关抖动在限时评测里等于零分，重试一次多半就好了。 */
  readonly maxRetries?: number;
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string;
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly supportsVision: boolean;
  private readonly doFetch: typeof fetch;
  private readonly maxRetries: number;

  constructor(options: OpenAICompatibleOptions) {
    this.name = options.name;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.baseUrl = options.baseUrl.replace(/\/$/, ''); // 去尾斜杠防双斜杠
    this.supportsVision = options.supportsVision;
    this.doFetch = options.fetchImpl ?? fetch;
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  }

  async chat(history: readonly Message[], options: ChatOptions = {}): Promise<ChatResponse> {
    const body = JSON.stringify({
      model: this.model,
      messages: toWireMessages(history, this.supportsVision),
      stream: false,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.topP !== undefined ? { top_p: options.topP } : {}),
      ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
      ...(options.tools !== undefined && options.tools.length > 0 ? { tools: options.tools.map(toWireTool) } : {}),
    });

    const raw = await this.post('/chat/completions', body, options.signal);
    const parsed = completionsResponseSchema.safeParse(raw);

    if (!parsed.success) {
      throw new Error(`${this.name}: 意外的响应形状: ${parsed.error.message}`);
    }
    const choice = parsed.data.choices[0];
    if (choice === undefined) {
      throw new Error(`${this.name}: 响应中不包含 choices`);
    }

    return {
      message: fromWireMessage(choice.message),
      ...(parsed.data.usage !== undefined ? { usage: toUsage(parsed.data.usage) } : {}),
      ...(choice.finish_reason !== null && choice.finish_reason !== undefined
        ? { finishReason: choice.finish_reason }
        : {}),
    };
  }

  async *chatStream(
    history: readonly Message[],
    options: ChatOptions = {},
  ): AsyncGenerator<StreamChunk, void, undefined> {
    const body = JSON.stringify({
      model: this.model,
      messages: toWireMessages(history, this.supportsVision),
      stream: true,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.topP !== undefined ? { top_p: options.topP } : {}),
      ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
      ...(options.tools !== undefined && options.tools.length > 0
        ? { tools: options.tools.map(toWireTool) }
        : {}),
    });

    // 流式入口的重试窗口只到"拿到可读响应体"为止：一旦开始 yield 增量，重发就会让
    // 消费方看到重复文本。已开流的失败（读到一半断）因此不在此重试，如实向上抛。
    const response = await this.postStream(body, options.signal);
    if (response.body === null) {
      throw new Error(`${this.name}.chatStream: 响应体为空`);
    }

    // 部分兼容网关会忽略 stream:true 而返回普通 JSON；识别非 SSE 响应并按阻塞结果回放增量，
    // 避免 SSE 解析器找不到 data: 行而静默交出空正文、finishReason 缺失的 unknown 收场。
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      const parsed = completionsResponseSchema.safeParse(await response.json());
      if (!parsed.success) {throw new Error(`${this.name}.chatStream: 非流式响应形状不符`);}
      const choice = parsed.data.choices[0];
      if (choice !== undefined) {
        if (choice.message.content !== undefined && choice.message.content !== null && choice.message.content !== '') {
          yield { type: 'text-delta', delta: choice.message.content };
        }
        for (const [index, call] of (choice.message.tool_calls ?? []).entries()) {
          yield { type: 'tool-call-delta', index, id: call.id, name: call.function.name, argumentsDelta: call.function.arguments };
        }
      }
      if (parsed.data.usage !== undefined) {yield { type: 'usage', usage: toUsage(parsed.data.usage) };}
      yield { type: 'end', finishReason: choice?.finish_reason ?? 'stop' };
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = ''; // 存上一块里没收到行尾的残段
    let ended = false; // 已发过 end 就不再补发：[DONE] 的 end 不带 finishReason，会覆盖真实结束原因

    // SSE 的 [DONE] 行之后服务端通常还挂着尾部字节；生成器无论怎么退出——读到 done、
    // 看到 [DONE] 早退、还是被消费方 .return() 掐断——都要把这条流处理干净，
    // 否则连接不回池（[DONE] 后 return 与消费方提前 break 是最常见的两条漏）。
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value === undefined) {
          continue;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) {
            continue;
          }
          const payload = trimmed.slice('data:'.length).trim();

          if (payload === '[DONE]') {
            if (!ended) {yield { type: 'end' };}
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }

          for (const event of chunksFromSseData(parsed)) {
            if (event.type === 'end') {ended = true;}
            yield event;
          }
        }
      }

      // 没有 [DONE] 就断流：补一个 end 让消费方收场，不覆盖已发出的 finishReason。
      if (!ended) {yield { type: 'end' };}
    } finally {
      await reader.cancel().catch(() => {/* 已结束的流无需再处理 */});
    }
  }

  /**
   * 流式请求拿到响应为止（含重试）；错误文案与 chat 一致。
   * 失败响应要先把体读完再丢，否则连接不回池。
   */
  private async postStream(body: string, signal?: AbortSignal): Promise<Response> {
    const url = endpointUrl(this.baseUrl, '/chat/completions');
    const response = await fetchWithRetry(this.doFetch, url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body,
      ...(signal !== undefined ? { signal } : {}),
    }, this.maxRetries);
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`${this.name} API 错误 ${response.status} ${response.statusText}: ${detail}`);
    }
    return response;
  }

  /**
   * 发一次请求并取回 JSON；可重试的失败按退避重发。
   *
   * 错误文案与不重试时一字不差（调用方与测试依赖它）：重试只是多试几次，最终还是那一句话。
   */
  private async post(path: string, body: string, signal?: AbortSignal): Promise<unknown> {
    const url = endpointUrl(this.baseUrl, path);
    const response = await fetchWithRetry(this.doFetch, url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body,
      ...(signal !== undefined ? { signal } : {}),
    }, this.maxRetries);
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`${this.name} API 错误 ${response.status} ${response.statusText}: ${detail}`);
    }
    return response.json();
  }
}

// ── 模块级纯函数：领域类型 ↔ wire 格式的双向翻译 ──

type WirePart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string; readonly detail?: string } };

type WireMessage = {
  role: Message['role'];
  content: string | readonly WirePart[];
  tool_calls?: readonly {
    readonly id: string;
    readonly type: 'function';
    readonly function: { readonly name: string; readonly arguments: string };
  }[];
  tool_call_id?: string;
};

function toWireMessages(history: readonly Message[], supportsVision: boolean): WireMessage[] {
  return history.map((message) => {
    const wire: WireMessage = { role: message.role, content: toWireContent(message, supportsVision) };

    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      return {
        ...wire,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      };
    }

    return message.toolCallId !== undefined ? { ...wire, tool_call_id: message.toolCallId } : wire;
  });
}

/**
 * content 序列化：含图片且模型支持时走 OpenAI 的多模态数组形式；
 * 不支持时图片降为 `[图片: <url>]` 文字占位——让模型知道“这里有张图我看不到”，
 * 而不是静默丢弃（静默丢会让模型以为自己已经看过）。
 */
function toWireContent(message: Message, supportsVision: boolean): string | readonly WirePart[] {
  const hasImage = message.content.some((part) => part.type === 'image_url' || part.type === 'image_data');
  if (!hasImage) {return textOf(message, supportsVision);}
  if (!supportsVision) {return textOf(message, false);}

  const parts: WirePart[] = [];
  for (const part of message.content) {
    if (part.type === 'text') {
      if (part.text !== '') {parts.push({ type: 'text', text: part.text });}
    } else if (part.type === 'image_url') {
      parts.push({
        type: 'image_url',
        image_url: {
          url: part.imageUrl.url,
          ...(part.imageUrl.detail !== undefined ? { detail: part.imageUrl.detail } : {}),
        },
      });
    } else if (part.type === 'image_data') {
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${part.mediaType};base64,${part.data}` },
      });
    } else if (part.type === 'tool_result') {
      parts.push({ type: 'text', text: part.content });
    }
  }
  return parts;
}

function textOf(message: Message, supportsVision: boolean): string {
  return message.content
    .map((part) => {
      if (part.type === 'text') {
        return part.text;
      }
      if (part.type === 'tool_result') {
        return part.content;
      }
      if (part.type === 'image_url') {
        // 图片不可用时给占位（supportsVision=true 的分支不会走到这里）；
        // ToolCallPart 无文字表示，落为空串。
        return supportsVision ? '' : `[图片: ${part.imageUrl.url.slice(0, 200)}]`;
      }
      if (part.type === 'image_data') {
        return `[图片: ${part.mediaType}, ${part.data.length} 字符]`;
      }
      return '';
    })
    .join('');
}

function toWireTool(tool: Tool): { type: 'function'; function: { name: string; description: string; parameters: unknown } } {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}

function fromWireMessage(wire: z.infer<typeof completionsResponseSchema>['choices'][number]['message']): Message {
  const toolCalls: ToolCall[] | undefined =
    wire.tool_calls !== undefined && wire.tool_calls !== null && wire.tool_calls.length > 0
      ? wire.tool_calls.map((call) => ({
          id: call.id,
          name: call.function.name,
          arguments: parseToolArguments(call.function.arguments),
        }))
      : undefined;

  return {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text: wire.content ?? '' }],
    createdAt: Date.now(),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
  };
}

function toUsage(wire: z.infer<typeof openAiUsageSchema>): TokenUsage {
  const cachedTokens = wire.prompt_tokens_details?.cached_tokens ?? wire.prompt_cache_hit_tokens;
  return {
    promptTokens: wire.prompt_tokens,
    completionTokens: wire.completion_tokens,
    totalTokens: wire.total_tokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

function chunksFromSseData(parsed: unknown): StreamChunk[] {
  const result = streamChunkSchema.safeParse(parsed);
  if (!result.success) {
    return [];
  }

  const data = result.data;
  const events: StreamChunk[] = [];
  const choice = data.choices[0];

  if (choice !== undefined) {
    const delta = choice.delta;

    if (delta?.content !== undefined && delta.content !== null && delta.content !== '') {
      events.push({ type: 'text-delta', delta: delta.content });
    }

    for (const tc of delta?.tool_calls ?? []) {
      events.push({
        type: 'tool-call-delta',
        index: tc.index,
        ...(tc.id !== undefined ? { id: tc.id } : {}),
        ...(tc.function?.name !== undefined ? { name: tc.function.name } : {}),
        argumentsDelta: tc.function?.arguments ?? '',
      });
    }

    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      events.push({ type: 'end', finishReason: choice.finish_reason });
    }
  }

  if (data.usage !== undefined && data.usage !== null) {
    events.push({ type: 'usage', usage: toUsage(data.usage) });
  }

  return events;
}
