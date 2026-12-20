/**
 * anthropic-provider.ts —— Anthropic Messages 方言
 *
 * Claude 系接口的差异点，全在这一层消化成领域类型：鉴权走 x-api-key 头加版本头；
 * system 不放消息列表而是顶层参数；工具调用是 content 里的 tool_use 块、结果以
 * user 角色下的 tool_result 块回填；max_tokens 必填所以缺省兜一个值；流式是
 * event/data 双行 SSE，靠块序号把增量拼回调用。结束原因的语义表与 OpenAI 系不同，
 * 映射成框架统一的 stop / tool_calls / length。
 */
import { randomUUID } from 'node:crypto';
import { endpointUrl } from './endpoint.js';
import { fetchWithRetry } from './retry.js';
import { z } from 'zod';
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

const ANTHROPIC_VERSION = '2023-06-01';
/** Anthropic 强制要求 max_tokens；配置缺席时的兜底值。 */
const DEFAULT_MAX_TOKENS = 4096;

/** 缺省重试次数：网关抖动在限时评测里等于零分，重试一次多半就好了（与 openai-chat 方言同口径）。 */
const DEFAULT_MAX_RETRIES = 2;

/** 阻塞响应：content 是异构块数组，按 type 分流。 */
const messagesResponseSchema = z.object({
  content: z.array(z.object({
    type: z.string(),
    text: z.string().optional(),
    id: z.string().optional(),
    name: z.string().optional(),
    input: z.unknown().optional(),
  })),
  stop_reason: z.string().nullable().optional(),
  usage: z.object({
    input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
    cache_read_input_tokens: z.number().optional(),
    cache_creation_input_tokens: z.number().optional(),
  }).optional(),
});

/** 流式事件的公共字段；type 分流后各自只取所需，形状宽容。 */
const streamEventSchema = z.object({
  type: z.string(),
  index: z.number().optional(),
  delta: z.object({
    type: z.string().optional(),
    text: z.string().optional(),
    partial_json: z.string().optional(),
    stop_reason: z.string().nullable().optional(),
  }).passthrough().optional(),
  content_block: z.object({
    type: z.string(),
    id: z.string().optional(),
    name: z.string().optional(),
  }).optional(),
  usage: z.object({
    input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
    cache_read_input_tokens: z.number().optional(),
    cache_creation_input_tokens: z.number().optional(),
  }).optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});

/** 线报文里的用量块：四个字段都可缺，缺席即该后端不报这项遥测。 */
interface AnthropicWireUsage {
  readonly input_tokens?: number | undefined;
  readonly output_tokens?: number | undefined;
  readonly cache_read_input_tokens?: number | undefined;
  readonly cache_creation_input_tokens?: number | undefined;
}

interface AnthropicWireBlock {
  readonly type: string;
  readonly text?: string;
  readonly id?: string;
  readonly name?: string;
  readonly input?: unknown;
  readonly source?: { readonly type: string; readonly url?: string; readonly media_type?: string; readonly data?: string };
  readonly tool_use_id?: string;
  readonly content?: string;
  readonly is_error?: boolean;
}

interface AnthropicWireMessage {
  readonly role: 'user' | 'assistant';
  readonly content: readonly AnthropicWireBlock[];
}

export interface AnthropicProviderOptions {
  readonly name?: string;
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly supportsVision: boolean;
  /**
   * 是否在稳定前缀上插入显式提示缓存断点。
   * Anthropic 不像 OpenAI/DeepSeek 那样自动缓存，必须显式打 cache_control 才命中；
   * 断点只落在 system（角色提示+工具声明之前的最稳定块）上，会话内字节不变，
   * 后续每轮复用。收益需以 TokenUsage.cachedTokens 遥测验证（见 config.cacheControl）。
   * 装配层由 config 解析后传入。
   */
  readonly cacheControl: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly maxRetries?: number;
}

export class AnthropicProvider implements LLMProvider {
  readonly name: string;
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly supportsVision: boolean;
  private readonly cacheControl: boolean;
  private readonly doFetch: typeof fetch;
  private readonly maxRetries: number;

  constructor(options: AnthropicProviderOptions) {
    this.name = options.name ?? 'anthropic';
    this.apiKey = options.apiKey;
    this.model = options.model;
    // baseUrl 只接受站点根：本方言自行拼 /v1/messages，拒绝带 /v1 的写法。
    const root = options.baseUrl.replace(/\/+$/, '');
    if (root.endsWith('/v1')) {throw new Error('anthropic 的 baseUrl 只接受站点根，不要带 /v1');}
    this.baseUrl = root;
    this.supportsVision = options.supportsVision;
    this.cacheControl = options.cacheControl;
    this.doFetch = options.fetchImpl ?? fetch;
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  }

  async chat(history: readonly Message[], options: ChatOptions = {}): Promise<ChatResponse> {
    const body = JSON.stringify(this.requestBody(history, options, false));
    const response = await fetchWithRetry(this.doFetch, endpointUrl(this.baseUrl, '/v1/messages'), {
      method: 'POST',
      headers: this.headers(),
      body,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }, this.maxRetries);
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`${this.name} API 错误 ${response.status} ${response.statusText}: ${detail}`);
    }

    const parsed = messagesResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new Error(`${this.name}: 意外的响应形状: ${parsed.error.message}`);
    }
    return fromAnthropicResponse(parsed.data);
  }

  async *chatStream(
    history: readonly Message[],
    options: ChatOptions = {},
  ): AsyncGenerator<StreamChunk, void, undefined> {
    const body = JSON.stringify(this.requestBody(history, options, true));
    const response = await fetchWithRetry(this.doFetch, endpointUrl(this.baseUrl, '/v1/messages'), {
      method: 'POST',
      headers: { ...this.headers(), Accept: 'text/event-stream' },
      body,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }, this.maxRetries);
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`${this.name} API 错误 ${response.status} ${response.statusText}: ${detail}`);
    }
    if (response.body === null) {
      throw new Error(`${this.name}.chatStream: 响应体为空`);
    }

    // tool_use 块的序号→协议 tool-call index 的映射：Anthropic 的 index 是内容块序，
    // 混着文本块；框架按调用序归并，两个计数不同源，必须自己发号。
    // usage 只发一次（循环按相加累积，重复发会双计）：input 在 message_start 已知，
    // 等到 message_delta 拿到 output 再合并发出。
    const slotByBlock = new Map<number, number>();
    let nextSlot = 0;
    let finishReason: string | undefined;
    let promptTokens = 0;
    let cachedTokens: number | undefined;
    let cacheCreationTokens: number | undefined;
    let usageEmitted = false;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {break;}
        if (value === undefined) {continue;}
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) {continue;}
          const payload = trimmed.slice('data:'.length).trim();
          if (payload === '' || payload === '[DONE]') {continue;}
          let raw: unknown;
          try {raw = JSON.parse(payload);} catch {continue;}
          const event = streamEventSchema.safeParse(raw);
          if (!event.success) {continue;}
          const data = event.data;

          if (data.type === 'content_block_start') {
            const block = data.content_block;
            if (block?.type === 'tool_use' && data.index !== undefined) {
              const slot = nextSlot;
              slotByBlock.set(data.index, slot);
              nextSlot += 1;
              yield {
                type: 'tool-call-delta', index: slot,
                id: block.id ?? randomUUID(),
                name: block.name ?? '',
                argumentsDelta: '',
              };
            }
          } else if (data.type === 'content_block_delta') {
            const delta = data.delta;
            if (delta?.type === 'text_delta' && delta.text !== undefined && delta.text !== '') {
              yield { type: 'text-delta', delta: delta.text };
            } else if (delta?.type === 'input_json_delta' && delta.partial_json !== undefined) {
              const slot = data.index !== undefined ? slotByBlock.get(data.index) : undefined;
              yield { type: 'tool-call-delta', index: slot ?? 0, argumentsDelta: delta.partial_json };
            }
          } else if (data.type === 'message_delta') {
            if (data.delta?.stop_reason !== undefined && data.delta.stop_reason !== null) {
              finishReason = mapStopReason(data.delta.stop_reason);
            }
            if (data.usage?.output_tokens !== undefined && !usageEmitted) {
              usageEmitted = true;
              yield { type: 'usage', usage: {
                promptTokens,
                completionTokens: data.usage.output_tokens,
                totalTokens: promptTokens + data.usage.output_tokens,
                ...(cachedTokens !== undefined ? { cachedTokens } : {}),
                ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
              } };
            }
          } else if (data.type === 'message_start') {
            if (data.usage?.input_tokens !== undefined) {promptTokens = data.usage.input_tokens;}
            if (data.usage?.cache_read_input_tokens !== undefined) {cachedTokens = data.usage.cache_read_input_tokens;}
            if (data.usage?.cache_creation_input_tokens !== undefined) {cacheCreationTokens = data.usage.cache_creation_input_tokens;}
          } else if (data.type === 'error') {
            throw new Error(`${this.name} 流式错误: ${data.error?.message ?? '未知'}`);
          }
        }
      }
      yield { type: 'end', ...(finishReason !== undefined ? { finishReason } : {}) };
    } finally {
      await reader.cancel().catch(() => {/* 流已随 done 结束，再取消是无操作 */});
    }
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-api-key': this.apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
    };
  }

  private requestBody(history: readonly Message[], options: ChatOptions, stream: boolean): Record<string, unknown> {
    const { system, messages } = toAnthropicMessages(history, this.supportsVision);
    // system 是整段提示里最稳定的部分，缓存断点只打在这里：会话内字节不变，
    // 后续每轮前缀命中。关闭时仍发纯字符串，报文形状与从前一致。
    const systemWire = this.cacheControl && system !== ''
      ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
      : system;
    const tools = options.tools !== undefined && options.tools.length > 0
      ? options.tools.map(toAnthropicTool)
      : undefined;
    // 工具定义同样稳定且在 system 之后；在最后一个工具块上再打一个断点，
    // 让"system + tools"整段前缀都进入缓存。Anthropic 以块级 cache_control 计。
    if (this.cacheControl && tools !== undefined && tools.length > 0) {
      const lastIndex = tools.length - 1;
      const last = tools[lastIndex];
      if (last !== undefined) {
        tools[lastIndex] = { name: last.name, description: last.description, input_schema: last.input_schema, cache_control: { type: 'ephemeral' } };
      }
    }
    return {
      model: this.model,
      messages,
      max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
      stream,
      ...(system !== '' ? { system: systemWire } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.topP !== undefined ? { top_p: options.topP } : {}),
      ...(tools !== undefined ? { tools } : {}),
    };
  }
}

// ── 领域 → Anthropic wire ──

/** system 抽出为顶层参数；tool 消息折叠进 user 角色的 tool_result 块。 */
function toAnthropicMessages(history: readonly Message[], supportsVision: boolean): { system: string; messages: AnthropicWireMessage[] } {
  let system = '';
  const messages: AnthropicWireMessage[] = [];

  for (const message of history) {
    if (message.role === 'system') {
      const text = blocksOf(message, supportsVision).map((b) => b.text ?? '').join('');
      system = system === '' ? text : `${system}\n${text}`;
      continue;
    }
    if (message.role === 'tool') {
      const blocks: AnthropicWireBlock[] = message.content
        .filter((p): p is { type: 'tool_result'; toolCallId: string; content: string; isError: boolean } => p.type === 'tool_result')
        .map((p) => ({ type: 'tool_result', tool_use_id: p.toolCallId, content: p.content, is_error: p.isError }));
      // tool_result 必须以 user 身份回填；前一包也是 user（连续工具结果）时并入同一消息。
      const last = messages[messages.length - 1];
      if (last !== undefined && last.role === 'user') {
        messages[messages.length - 1] = { role: 'user', content: [...last.content, ...blocks] };
      } else {
        messages.push({ role: 'user', content: blocks });
      }
      continue;
    }
    const blocks = blocksOf(message, supportsVision);
    for (const call of message.toolCalls ?? []) {
      blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments });
    }
    // Anthropic 拒收空 content；纯空 assistant（理论上不该出现）补一个占位文本块。
    messages.push({ role: message.role === 'assistant' ? 'assistant' : 'user', content: blocks.length > 0 ? blocks : [{ type: 'text', text: ' ' }] });
  }
  return { system, messages };
}

function blocksOf(message: Message, supportsVision: boolean): AnthropicWireBlock[] {
  const blocks: AnthropicWireBlock[] = [];
  for (const part of message.content) {
    if (part.type === 'text' && part.text !== '') {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      // 与 OpenAI 方言同一策略：支持则原样传 URL 源，不支持则文字占位，绝不静默丢。
      if (supportsVision) {
        blocks.push({ type: 'image', source: { type: 'url', url: part.imageUrl.url } });
      } else {
        blocks.push({ type: 'text', text: `[图片: ${part.imageUrl.url.slice(0, 200)}]` });
      }
    } else if (part.type === 'image_data') {
      // 本地图片产物必须走 base64 源：Anthropic 的 url 源不接受 data: URL。
      if (supportsVision) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } });
      } else {
        blocks.push({ type: 'text', text: `[图片: ${part.mediaType}, ${part.data.length} 字符]` });
      }
    } else if (part.type === 'tool_result') {
      blocks.push({ type: 'tool_result', tool_use_id: part.toolCallId, content: part.content, is_error: part.isError });
    }
  }
  return blocks;
}

interface AnthropicToolWire {
  readonly name: string;
  readonly description: string;
  readonly input_schema: unknown;
  /** 显式缓存断点（cacheControl 开启时打在最后一个工具块上）。 */
  readonly cache_control?: { readonly type: 'ephemeral' };
}

function toAnthropicTool(tool: Tool): AnthropicToolWire {
  return { name: tool.name, description: tool.description, input_schema: tool.parameters };
}

// ── Anthropic wire → 领域 ──

function fromAnthropicResponse(data: z.infer<typeof messagesResponseSchema>): ChatResponse {
  const texts: string[] = [];
  const calls: ToolCall[] = [];
  for (const block of data.content) {
    if (block.type === 'text' && block.text !== undefined) {texts.push(block.text);}
    else if (block.type === 'tool_use') {
      calls.push({ id: block.id ?? randomUUID(), name: block.name ?? '', arguments: (block.input ?? {}) as Record<string, unknown> });
    }
  }
  const message: Message = {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text: texts.join('') }],
    createdAt: Date.now(),
    ...(calls.length > 0 ? { toolCalls: calls } : {}),
  };
  return {
    message,
    ...(data.usage !== undefined ? { usage: toUsage(data.usage) } : {}),
    ...(data.stop_reason !== null && data.stop_reason !== undefined ? { finishReason: mapStopReason(data.stop_reason) } : {}),
  };
}

function toUsage(usage: AnthropicWireUsage): TokenUsage {
  const prompt = usage.input_tokens ?? 0;
  const completion = usage.output_tokens ?? 0;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: prompt + completion,
    ...(usage.cache_read_input_tokens !== undefined ? { cachedTokens: usage.cache_read_input_tokens } : {}),
    ...(usage.cache_creation_input_tokens !== undefined ? { cacheCreationTokens: usage.cache_creation_input_tokens } : {}),
  };
}

/** 语义表：Anthropic 的停止原因映射到框架统一的 end 语义。 */
function mapStopReason(reason: string): string {
  switch (reason) {
    case 'end_turn': return 'stop';
    case 'tool_use': return 'tool_calls';
    case 'max_tokens': return 'length';
    case 'stop_sequence': return 'stop';
    default: return reason;
  }
}
