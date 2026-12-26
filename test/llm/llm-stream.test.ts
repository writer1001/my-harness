/**
 * llm-stream.test.ts —— 后端层的两条底线：取消语义与流释放
 *
 * router 旧行为把"调用方取消"当成"这个后端坏了"：signal 对所有后端同样生效，
 * Ctrl+C 之后它还是挨个试完全部后端、写满日志才收场。文本协议旧行为在收尾时
 * 硬编码 finishReason:'stop'，把后端的 length（截断）吞掉——agent-loop 专门
 * 盯着 length 判"输出被长度截断"，兜底装饰器把证据吃了。三个 provider 的流式
 * 读取此前也没有释放路径：[DONE] 后的 return、消费方 .return() 掐断生成器，都会把
 * 响应体连同它的连接晾在外面——三家方言的 SSE 帧形状不同，逐个实证而非按同构推断。
 */
import { describe, expect, it } from 'vitest';
import { LLMProviderRouter } from '../../src/implementations/llm/router.js';
import { OpenAICompatibleProvider } from '../../src/implementations/llm/openai-compatible.js';
import { AnthropicProvider } from '../../src/implementations/llm/anthropic-provider.js';
import { GeminiProvider } from '../../src/implementations/llm/gemini-provider.js';
import { TextToolProtocolProvider } from '../../src/implementations/llm/tool-text-protocol.js';
import type { ChatResponse, LLMProvider, Message, StreamChunk } from '../../src/types/index.js';

const msg = (text: string): Message =>
  ({ id: 'i', role: 'assistant', content: [{ type: 'text', text }], createdAt: 0 });

describe('router 的取消语义', () => {
  function counted(probe: { calls: number }): LLMProvider {
    return {
      model: 'probe',
      async chat(): Promise<ChatResponse> {probe.calls += 1; return { message: msg('不该到达'), finishReason: 'stop' };},
      async *chatStream() {probe.calls += 1; yield { type: 'end', finishReason: 'stop' };},
    };
  }

  it('signal 已 abort：一个后端都不碰（此前会挨个白烧）', async () => {
    const ac = new AbortController();
    ac.abort();
    const a = { calls: 0 };
    const b = { calls: 0 };
    const router = new LLMProviderRouter([counted(a), counted(b)]);
    await expect(router.chat([], { signal: ac.signal })).rejects.toThrow('取消');
    expect(a.calls + b.calls).toBe(0);
    // 生成器要驱动到第一次 next() 才执行函数体，抛错只能这样接：
    const drive = (async () => { for await (const _c of router.chatStream([], { signal: ac.signal })) {void _c;} })();
    await expect(drive).rejects.toThrow('取消');
    expect(a.calls + b.calls).toBe(0);
  });

  it('调用途中被取消：不再换下一个后端', async () => {
    const ac = new AbortController();
    const second = { calls: 0 };
    const first: LLMProvider = {
      model: 'slow',
      async chat(): Promise<ChatResponse> {
        ac.abort();
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      },
      async *chatStream() {throw new Error('unused');},
    };
    const router = new LLMProviderRouter([first, counted(second)]);
    await expect(router.chat([], { signal: ac.signal })).rejects.toThrow('aborted');
    expect(second.calls).toBe(0);
  });
});

describe('OpenAI 方言的流释放', () => {
  /** 一条只喂一帧的 SSE 流：探针记 cancel 与拉取次数。 */
  function sseStream(frames: readonly string[], close: boolean) {
    let cancelled = 0;
    let pulled = 0;
    const inner = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) {controller.enqueue(new TextEncoder().encode(frame));}
        if (close) {controller.close();}
      },
      pull() {pulled += 1;},
      cancel() {cancelled += 1;},
    });
    return { body: { cancel: () => inner.cancel(), getReader: () => inner.getReader() }, cancelled: () => cancelled, pulled: () => pulled };
  }

  function providerWith(body: unknown): OpenAICompatibleProvider {
    const response = {
      ok: true, status: 200, statusText: 'OK', url: '',
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body,
    } as unknown as Response;
    return new OpenAICompatibleProvider({ supportsVision: false,
      name: 't', apiKey: 'k', model: 'm', baseUrl: 'https://x.test',
      fetchImpl: (async () => response) as unknown as typeof fetch,
    });
  }

  it('[DONE] 早退也取消流（旧写法 return 后连接晾在外面）', async () => {
    const stream = sseStream(['data: {"choices":[{"delta":{"content":"半句"}}]}\n\ndata: [DONE]\n\n', '尾部残留字节'], true);
    const provider = providerWith(stream.body);
    const got: string[] = [];
    for await (const chunk of provider.chatStream([])) {got.push(chunk.type);}
    expect(got).toContain('text-delta');
    expect(got.at(-1)).toBe('end');
    expect(stream.cancelled()).toBe(1);
  });

  it('消费方 .return() 掐断生成器时取消流（循环里 break 的真实后果）', async () => {
    const stream = sseStream(['data: {"choices":[{"delta":{"content":"首段"}}]}\n\n'], false);
    const provider = providerWith(stream.body);
    const iterator = provider.chatStream([]);
    const first = await iterator.next();
    expect(first.done).toBe(false);
    await iterator.return?.();
    expect(stream.cancelled()).toBe(1);
  });
});

describe('Anthropic / Gemini 方言的流释放', () => {
  // 三家共用同一条纪律（不读完就得 cancel），但 SSE 帧形状各异，逐个实证而非按同构推断。
  const frames = {
    // 帧必须能立刻产出一个 chunk：只喂 message_start 这类记账事件会让首 next() 卡在等下一块。
    anthropic: 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半段"}}\n\n',
    gemini: 'data: {"candidates":[{"content":{"parts":[{"text":"半段"}]}}]}\n\n',
  } as const;

  function streamOf(frame: string) {
    let cancelled = 0;
    const inner = new ReadableStream<Uint8Array>({
      start(c) {c.enqueue(new TextEncoder().encode(frame));},   // 不 close：模拟连接仍开着
      cancel() {cancelled += 1;},
    });
    return { body: { cancel: () => inner.cancel(), getReader: () => inner.getReader() }, cancelled: () => cancelled };
  }

  function provider(kind: keyof typeof frames, body: unknown): LLMProvider {
    const response = {
      ok: true, status: 200, statusText: 'OK', url: '',
      headers: new Headers({ 'content-type': 'text/event-stream' }), body,
    } as unknown as Response;
    const fetchImpl = (async () => response) as unknown as typeof fetch;
    if (kind === 'anthropic') {
      return new AnthropicProvider({ supportsVision: false, cacheControl: false, name: 'a', apiKey: 'k', model: 'm', baseUrl: 'https://x.test', fetchImpl });
    }
    return new GeminiProvider({ supportsVision: false, name: 'g', apiKey: 'k', model: 'm', baseUrl: 'https://x.test', fetchImpl });
  }

  for (const kind of ['anthropic', 'gemini'] as const) {
    it(`${kind}：消费方掐断生成器后响应体被取消`, async () => {
      const stream = streamOf(frames[kind]);
      const iterator = provider(kind, stream.body).chatStream([]);
      const first = await iterator.next();
      expect(first.done).toBe(false);
      await iterator.return?.();
      expect(stream.cancelled()).toBe(1);
    });
  }
});

describe('文本协议装饰器', () => {
  class Inner implements LLMProvider {
    readonly model = 'inner';
    constructor(private readonly chunks: readonly { type: string; delta?: string; finishReason?: string }[]) {}
    async chat(): Promise<ChatResponse> {return { message: msg(''), finishReason: 'stop' };}
    async *chatStream(): AsyncGenerator<StreamChunk, void, undefined> {
      for (const c of this.chunks) {
        if (c.type === 'text-delta') {yield { type: 'text-delta', delta: c.delta ?? '' };}
        else {yield { type: 'end', ...(c.finishReason !== undefined ? { finishReason: c.finishReason } : {}) };}
      }
    }
  }
  const tool = { name: 'x', description: 'd', parameters: { type: 'object' as const }, execute: async () => ({ ok: true as const, data: '' }) };

  it('后端以 length 收尾且无调用块：收尾原因透传，不改写成 stop', async () => {
    const wrapped = new TextToolProtocolProvider(new Inner([
      { type: 'text-delta', delta: '被长度砍断的半' },
      { type: 'end', finishReason: 'length' },
    ]));
    const chunks = [];
    for await (const c of wrapped.chatStream([], { tools: [tool] })) {chunks.push(c);}
    const end = chunks[chunks.length - 1];
    expect(end).toMatchObject({ type: 'end', finishReason: 'length' });
  });

  it('调用块与寒暄各占一个围栏：靠前那个仍被识别（回归：旧实现只看末围栏）', async () => {
    const wrapped = new TextToolProtocolProvider(new Inner([
      { type: 'text-delta', delta: '```json\n{"call":{"name":"x","arguments":{"a":1}}}\n```\n```text\n好的，已为您处理。\n```' },
      { type: 'end', finishReason: 'stop' },
    ]));
    let call: string | undefined;
    for await (const c of wrapped.chatStream([], { tools: [tool] })) {
      if (c.type === 'tool-call-delta') {call = c.name;}
    }
    expect(call).toBe('x');   // 旧实现在这里把调用当无、寒暄当最终回答
  });

  it('候选全不可解析时 fail-open：不做"从散文里抠 JSON"的激进兜底', () => {
    // 回退只到"整段裸文本"为止：文本里混着围栏与散文时 JSON.parse 必败，这是有意的边界——
    // 抠子串会误伤正常回答，交回原文让模型与人都看得见，比瞎猜调用安全。
    const messy = '```json\n{坏掉的 JSON,\n```\n我再说明一下。';
    return import('../../src/implementations/llm/tool-text-protocol.js').then((mod) => {
      expect(mod.parseCall(messy)).toBeUndefined();
      expect(mod.parseCall('{"call":{"name":"x","arguments":{}}}')?.name).toBe('x');
    });
  });
});
