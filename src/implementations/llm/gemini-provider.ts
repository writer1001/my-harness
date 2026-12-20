/**
 * gemini-provider.ts —— Google generateContent 方言
 *
 * Gemini 接口的差异点在这一层消化：模型名进 URL 路径而非请求体；鉴权走
 * x-goog-api-key 头；assistant 角色叫 model；system 是顶层 systemInstruction；
 * 工具调用是 parts 里的 functionCall，结果以 functionResponse 回填且要求带函数名
 * （领域的 toolCallId 反查回名字）；用量在 usageMetadata，字段名自成一派。
 *
 * 图片的限制要如实说：该方言只收内联 base64，不收 URL，而代为抓取图片会引入
 * 一个框架管不到的新出网点，所以 URL 型图片在此一律降级为文字占位；
 * 但工具产物的内联图片（image_data）可走原生 inlineData，无需框架代为抓取。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { endpointUrl } from './endpoint.js';
import { fetchWithRetry } from './retry.js';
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

/** 缺省重试次数：网关抖动在限时评测里等于零分，重试一次多半就好了（与 openai-chat 方言同口径）。 */
const DEFAULT_MAX_RETRIES = 2;

const responseSchema = z.object({
  candidates: z.array(z.object({
    content: z.object({
      role: z.string().optional(),
      parts: z.array(z.object({
        text: z.string().optional(),
        functionCall: z.object({
          id: z.string().optional(),
          name: z.string().optional(),
          args: z.unknown().optional(),
        }).optional(),
      })).optional(),
    }).optional(),
    finishReason: z.string().optional(),
  })).optional(),
  usageMetadata: z.object({
    promptTokenCount: z.number().optional(),
    candidatesTokenCount: z.number().optional(),
    totalTokenCount: z.number().optional(),
    cachedContentTokenCount: z.number().optional(),
  }).optional(),
});

interface GeminiPart {
  readonly text?: string;
  readonly inlineData?: { readonly mimeType: string; readonly data: string };
  readonly functionCall?: { readonly id?: string; readonly name: string; readonly args: unknown };
  readonly functionResponse?: { readonly id?: string; readonly name: string; readonly response: unknown };
}

interface GeminiContent {
  readonly role: 'user' | 'model';
  readonly parts: readonly GeminiPart[];
}

export interface GeminiProviderOptions {
  readonly name?: string;
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly supportsVision: boolean;   // 仅对内联图片生效；URL 型图片仍降级为文字占位
  readonly fetchImpl?: typeof fetch;
  readonly maxRetries?: number;
}

export class GeminiProvider implements LLMProvider {
  readonly name: string;
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly supportsVision: boolean;
  private readonly doFetch: typeof fetch;
  private readonly maxRetries: number;

  constructor(options: GeminiProviderOptions) {
    this.name = options.name ?? 'gemini';
    this.apiKey = options.apiKey;
    this.model = options.model;
    // baseUrl 只接受站点根：本方言自行拼 /v1beta/models，拒绝带 /v1beta 的写法。
    const root = options.baseUrl.replace(/\/+$/, '');
    if (root.endsWith('/v1beta')) {throw new Error('gemini 的 baseUrl 只接受站点根，不要带 /v1beta');}
    this.baseUrl = root;
    this.supportsVision = options.supportsVision;
    this.doFetch = options.fetchImpl ?? fetch;
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  }

  async chat(history: readonly Message[], options: ChatOptions = {}): Promise<ChatResponse> {
    const raw = await this.post('generateContent', this.requestBody(history, options), options.signal);
    const parsed = responseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`${this.name}: 意外的响应形状: ${parsed.error.message}`);
    }
    return fromGeminiResponse(parsed.data);
  }

  async *chatStream(
    history: readonly Message[],
    options: ChatOptions = {},
  ): AsyncGenerator<StreamChunk, void, undefined> {
    const url = endpointUrl(this.baseUrl, `/v1beta/models/${encodeURIComponent(this.model)}:streamGenerateContent`) + '?alt=sse';
    const response = await fetchWithRetry(this.doFetch, url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(this.requestBody(history, options)),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }, this.maxRetries);
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`${this.name} API 错误 ${response.status} ${response.statusText}: ${detail}`);
    }
    if (response.body === null) {
      throw new Error(`${this.name}.chatStream: 响应体为空`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // 同一段回答里可能切出多个 functionCall；index 按出现顺序自增。
    // usageMetadata 是累计快照不是增量，而循环按相加累积 usage——所以逐行暂存最新值，
    // 收尾前只发一次。
    let slots = 0;
    let lastUsage: TokenUsage | undefined;

    // 同上：finishReason 分支的 return 与消费方掐断都会把尾部字节留在流上，
    // 任何退出路径都要把这条流处理干净，不读完就得 cancel，否则连接不回池。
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
          const parsed = responseSchema.safeParse(raw);
          if (!parsed.success) {continue;}

          const candidate = parsed.data.candidates?.[0];
          for (const part of candidate?.content?.parts ?? []) {
            if (part.text !== undefined && part.text !== '') {
              yield { type: 'text-delta', delta: part.text };
            }
            if (part.functionCall !== undefined) {
              // Gemini 的函数调用不分片增量：一次给全 args，整段序列化后按一槽发出。
              yield {
                type: 'tool-call-delta', index: slots,
                id: part.functionCall.id ?? randomUUID(),
                ...(part.functionCall.name !== undefined ? { name: part.functionCall.name } : {}),
                argumentsDelta: JSON.stringify(part.functionCall.args ?? {}),
              };
              slots += 1;
            }
          }
          if (parsed.data.usageMetadata !== undefined) {lastUsage = toUsage(parsed.data.usageMetadata);}
          const finish = candidate?.finishReason;
          if (finish !== undefined && finish !== '') {
            if (lastUsage !== undefined) {yield { type: 'usage', usage: lastUsage };}
            // 有调用时以调用语义收尾；STOP 且无调用才是收敛。发完即退，不再补第二个 end。
            yield { type: 'end', finishReason: slots > 0 ? 'tool_calls' : mapFinishReason(finish) };
            return;
          }
        }
      }
      yield { type: 'end' };
    } finally {
      await reader.cancel().catch(() => {/* 流已随 done 结束，再取消是无操作 */});
    }
  }

  private async post(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const response = await fetchWithRetry(this.doFetch, endpointUrl(this.baseUrl, `/v1beta/models/${encodeURIComponent(this.model)}:${method}`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(body),
      ...(signal !== undefined ? { signal } : {}),
    }, this.maxRetries);
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`${this.name} API 错误 ${response.status} ${response.statusText}: ${detail}`);
    }
    return response.json();
  }

  private requestBody(history: readonly Message[], options: ChatOptions): Record<string, unknown> {
    return {
      ...toGeminiContents(history, this.supportsVision),
      generationConfig: {
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.topP !== undefined ? { topP: options.topP } : {}),
        ...(options.maxTokens !== undefined ? { maxOutputTokens: options.maxTokens } : {}),
      },
      ...(options.tools !== undefined && options.tools.length > 0
        ? { tools: [{ functionDeclarations: options.tools.map(toGeminiDeclaration) }] }
        : {}),
    };
  }
}

// ── 领域 → Gemini wire ──

/**
 * toolCallId → 函数名 的反查表：functionResponse 要求带名字，而领域里结果消息只
 * 携调用号。先全窗扫一遍再映射，恢复的历史同样成立。
 */
function toGeminiContents(history: readonly Message[], supportsVision: boolean): { contents: GeminiContent[]; systemInstruction?: { parts: { text: string }[] } } {
  const nameById = new Map<string, string>();
  for (const message of history) {
    for (const call of message.toolCalls ?? []) {nameById.set(call.id, call.name);}
  }

  const contents: GeminiContent[] = [];
  let systemText = '';
  for (const message of history) {
    if (message.role === 'system') {
      const text = message.content.filter((p) => p.type === 'text').map((p) => (p.type === 'text' ? p.text : '')).join('\n');
      systemText = systemText === '' ? text : `${systemText}\n${text}`;
      continue;
    }
    if (message.role === 'tool') {
      const parts: GeminiPart[] = message.content
        .filter((p): p is { type: 'tool_result'; toolCallId: string; content: string; isError: boolean } => p.type === 'tool_result')
        .map((p) => ({
          functionResponse: {
            name: nameById.get(p.toolCallId) ?? 'tool',
            response: p.isError ? { error: p.content } : { output: p.content },
            id: p.toolCallId,
          },
        }));
      // 与 Anthropic 层同口径：连续 tool 结果并入同一个 user content。
      // 只在上一包确实是纯 tool 结果时合并——历史里偶尔出现 [user 文本, tool] 时，
      // 把工具结果并进用户文本会改变语义，此时另起一条 user content。
      const lastIndex = contents.length - 1;
      const last = contents[lastIndex];
      const lastIsToolResults = last?.role === 'user'
        && last.parts.length > 0
        && last.parts.every((part) => 'functionResponse' in part);
      if (lastIsToolResults) {
        contents[lastIndex] = { role: 'user', parts: [...last.parts, ...parts] };
      } else {
        contents.push({ role: 'user', parts });
      }
      continue;
    }
    const parts: GeminiPart[] = [];
    for (const part of message.content) {
      if (part.type === 'text' && part.text !== '') {parts.push({ text: part.text });}
      // 图片见文件头说明：URL 型输入该方言不收，一律占位；内联图片走原生 inlineData。
      else if (part.type === 'image_url') {parts.push({ text: `[图片: ${part.imageUrl.url.slice(0, 200)}]` });}
      else if (part.type === 'image_data') {
        parts.push(supportsVision
          ? { inlineData: { mimeType: part.mediaType, data: part.data } }
          : { text: `[图片: ${part.mediaType}, ${part.data.length} 字符]` });
      }
      else if (part.type === 'tool_result') {parts.push({ text: part.content });}
    }
    for (const call of message.toolCalls ?? []) {
      parts.push({ functionCall: { name: call.name, args: call.arguments, id: call.id } });
    }
    contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts: parts.length > 0 ? parts : [{ text: ' ' }] });
  }
  return systemText === ''
    ? { contents }
    : { contents, systemInstruction: { parts: [{ text: systemText }] } };
}

function toGeminiDeclaration(tool: Tool): { name: string; description: string; parameters: unknown } {
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}

// ── Gemini wire → 领域 ──

function fromGeminiResponse(data: z.infer<typeof responseSchema>): ChatResponse {
  const candidate = data.candidates?.[0];
  const texts: string[] = [];
  const calls: ToolCall[] = [];
  for (const part of candidate?.content?.parts ?? []) {
    if (part.text !== undefined && part.text !== '') {texts.push(part.text);}
    if (part.functionCall !== undefined) {
      calls.push({ id: part.functionCall.id ?? randomUUID(), name: part.functionCall.name ?? '', arguments: (part.functionCall.args ?? {}) as Record<string, unknown> });
    }
  }
  const message: Message = {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text: texts.join('') }],
    createdAt: Date.now(),
    ...(calls.length > 0 ? { toolCalls: calls } : {}),
  };
  const finish = candidate?.finishReason;
  return {
    message,
    ...(data.usageMetadata !== undefined ? { usage: toUsage(data.usageMetadata) } : {}),
    ...(calls.length > 0
      ? { finishReason: 'tool_calls' }
      : finish !== undefined ? { finishReason: mapFinishReason(finish) } : {}),
  };
}

function toUsage(meta: z.infer<typeof responseSchema>['usageMetadata']): TokenUsage {
  const prompt = meta?.promptTokenCount ?? 0;
  const completion = meta?.candidatesTokenCount ?? 0;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: meta?.totalTokenCount ?? prompt + completion,
    ...(meta?.cachedContentTokenCount !== undefined ? { cachedTokens: meta.cachedContentTokenCount } : {}),
  };
}

function mapFinishReason(reason: string): string {
  switch (reason) {
    case 'STOP': return 'stop';
    case 'MAX_TOKENS': return 'length';
    case 'SAFETY': return 'content_filter';
    default: return reason.toLowerCase();
  }
}
