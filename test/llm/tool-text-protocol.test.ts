/**
 * tool-text-protocol.test.ts —— 文本工具协议包装器
 *
 * 假后端记录收到的历史与选项，返回/流吐可控文本；断言协议注记的注入位置、
 * 围栏与裸 JSON 两种调用写法、fail-open、以及流式"缓冲后定型"的 chunk 形状。
 */
import { describe, expect, it } from 'vitest';
import { TextToolProtocolProvider, parseCall } from '../../src/implementations/llm/tool-text-protocol.js';
import { createMessage } from '../../src/implementations/session/index.js';
import type { ChatOptions, ChatResponse, LLMProvider, Message, StreamChunk } from '../../src/types/index.js';
import type { Tool } from '../../src/types/index.js';

class FakeProvider implements LLMProvider {
  readonly model = 'fake-model';
  readonly seen: Array<{ history: Message[]; options: ChatOptions }> = [];
  constructor(private readonly reply: string) {}
  async chat(history: readonly Message[], options: ChatOptions = {}): Promise<ChatResponse> {
    this.seen.push({ history: [...history], options });
    return { message: createMessage({ role: 'assistant', content: this.reply }), finishReason: 'stop' };
  }
  async *chatStream(history: readonly Message[], options: ChatOptions = {}): AsyncGenerator<StreamChunk, void, undefined> {
    this.seen.push({ history: [...history], options });
    const mid = Math.ceil(this.reply.length / 2);
    yield { type: 'text-delta', delta: this.reply.slice(0, mid) };
    yield { type: 'text-delta', delta: this.reply.slice(mid) };
    yield { type: 'end', finishReason: 'stop' };
  }
}

const tool: Tool = {
  name: 'web-fetch',
  description: '抓取网页',
  parameters: { type: 'object', properties: { url: { type: 'string' } } },
  execute: async () => ({ ok: true, data: '' }),
};

const base = [createMessage({ role: 'system', content: '你是助手' }), createMessage({ role: 'user', content: '看页面' })];

describe('TextToolProtocolProvider.chat', () => {
  it('无工具时原样直通（历史与选项都不动）', async () => {
    const inner = new FakeProvider('普通回答');
    const p = new TextToolProtocolProvider(inner);
    const r = await p.chat(base);
    expect(r.message.content[0]).toMatchObject({ type: 'text', text: '普通回答' });
    expect(inner.seen[0]?.history[0]?.content[0]).toMatchObject({ type: 'text', text: '你是助手' });
    expect(inner.seen[0]?.options.tools).toBeUndefined();
  });

  it('有工具：协议注记并入 system、tools 从选项剥离、围栏调用解析回 ToolCall', async () => {
    const reply = '好，我来取。\n```json\n{"call":{"name":"web-fetch","arguments":{"url":"https://x.test"}}}\n```';
    const inner = new FakeProvider(reply);
    const p = new TextToolProtocolProvider(inner);
    const r = await p.chat(base, { tools: [tool] });

    const systemText = (inner.seen[0]?.history[0]?.content ?? []).map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(systemText).toContain('文本工具协议');
    expect(systemText).toContain('web-fetch');
    expect(inner.seen[0]?.options.tools).toBeUndefined();

    expect(r.finishReason).toBe('tool_calls');
    expect(r.message.toolCalls).toHaveLength(1);
    expect(r.message.toolCalls?.[0]).toMatchObject({ name: 'web-fetch', arguments: { url: 'https://x.test' } });
    const text = (r.message.content[0] ?? { type: 'text', text: '' }).type === 'text'
      ? (r.message.content[0] as { text: string }).text : '';
    expect(text).toBe('好，我来取。'); // JSON 块被摘除，寒暄保留
  });

  it('裸 JSON 调用同样识别；非调用文本 fail-open 原样返回', async () => {
    const bare = new TextToolProtocolProvider(new FakeProvider('{"call":{"name":"x","arguments":{}}}'));
    const rb = await bare.chat(base, { tools: [tool] });
    expect(rb.message.toolCalls?.[0]?.name).toBe('x');

    const plain = new TextToolProtocolProvider(new FakeProvider('这是最终回答'));
    const rp = await plain.chat(base, { tools: [tool] });
    expect(rp.message.toolCalls).toBeUndefined();
    expect(rp.message.content[0]).toMatchObject({ type: 'text', text: '这是最终回答' });
  });

  it('无 system 的历史：协议注记补一条 system 在首', async () => {
    const inner = new FakeProvider('答');
    const p = new TextToolProtocolProvider(inner);
    await p.chat([createMessage({ role: 'user', content: 'q' })], { tools: [tool] });
    expect(inner.seen[0]?.history[0]?.role).toBe('system');
  });
});

describe('TextToolProtocolProvider.chatStream', () => {
  it('调用型回复：文本块剥离后吐一次调用 delta，收尾 tool_calls', async () => {
    const p = new TextToolProtocolProvider(new FakeProvider('```json\n{"call":{"name":"web-fetch","arguments":{"url":"u"}}}\n```'));
    const chunks: StreamChunk[] = [];
    for await (const c of p.chatStream(base, { tools: [tool] })) {chunks.push(c);}
    expect(chunks.filter((c) => c.type === 'text-delta')).toHaveLength(0);
    const delta = chunks.find((c) => c.type === 'tool-call-delta');
    expect(delta).toMatchObject({ index: 0, name: 'web-fetch', argumentsDelta: '{"url":"u"}' });
    expect(chunks.at(-1)).toEqual({ type: 'end', finishReason: 'tool_calls' });
  });

  it('最终回答：分片合并为一次性 text-delta（缓冲代价按文档）', async () => {
    const p = new TextToolProtocolProvider(new FakeProvider('前半后半'));
    const chunks: StreamChunk[] = [];
    for await (const c of p.chatStream(base, { tools: [tool] })) {chunks.push(c);}
    expect(chunks.filter((c) => c.type === 'text-delta')).toEqual([{ type: 'text-delta', delta: '前半后半' }]);
    expect(chunks.at(-1)).toEqual({ type: 'end', finishReason: 'stop' });
  });

  it('无工具时逐片透传，不缓冲', async () => {
    const p = new TextToolProtocolProvider(new FakeProvider('abcdef'));
    const chunks: StreamChunk[] = [];
    for await (const c of p.chatStream(base)) {chunks.push(c);}
    expect(chunks.filter((c) => c.type === 'text-delta')).toHaveLength(2);
  });
});

describe('parseCall', () => {
  it('形状不合的一律拒：无 call 键、name 空、arguments 非对象', () => {
    expect(parseCall('{"call":{"name":"","arguments":{}}}')).toBeUndefined();
    expect(parseCall('{"call":{"name":"t","arguments":[1]}}')).toBeUndefined();
    expect(parseCall('{"call":{"name":"t"}}')).toBeDefined(); // arguments 可缺省 = 空对象
    expect(parseCall('{"answer":"just text"}')).toBeUndefined();
  });
});
