/**
 * wire-anthropic.test.ts —— Anthropic 方言的双向映射钉桩
 *
 * 照 vision-wire 的先例：mock fetch 记录出站请求体与头，喂罐头入站报文，
 * 断言领域↔wire 的每个翻译点——system 顶层化、tool_use/tool_result 块、
 * 停止原因映射、流式块序号的自发放号。零网络。
 */
import { describe, expect, it } from 'vitest';
import { AnthropicProvider } from '../../src/implementations/llm/anthropic-provider.js';
import { createMessage } from '../../src/implementations/session/index.js';
import type { Message } from '../../src/types/index.js';

interface Outbound { url: string; headers: Record<string, string>; body: Record<string, unknown> }

function providerReturning(response: Response, out: Outbound[]): AnthropicProvider {
  return new AnthropicProvider({ supportsVision: false, cacheControl: false,
    apiKey: 'sk-ant-test',
    model: 'claude-test',
    baseUrl: 'https://api.anthropic.com',
    fetchImpl: async (url, init) => {
      out.push({
        url: String(url),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return response;
    },
  });
}

const json = (obj: unknown): Response => new Response(JSON.stringify(obj), {
  status: 200, headers: { 'content-type': 'application/json' },
});

const history: Message[] = [
  createMessage({ role: 'system', content: '你是助手' }),
  createMessage({ role: 'user', content: '查一下' }),
  createMessage({ role: 'assistant', content: '调工具', toolCalls: [{ id: 'c1', name: 'web-fetch', arguments: { url: 'https://x.test' } }] }),
  createMessage({ role: 'tool', content: [{ type: 'tool_result', toolCallId: 'c1', content: '页面正文', isError: false }], toolCallId: 'c1' }),
];

describe('AnthropicProvider.chat（阻塞）', () => {
  it('出站：system 抽出顶层、鉴权与版本头、URL 正确', async () => {
    const out: Outbound[] = [];
    const p = providerReturning(json({ content: [{ type: 'text', text: '答' }], stop_reason: 'end_turn' }), out);
    const r = await p.chat(history);
    expect(r.message.content[0]).toMatchObject({ type: 'text', text: '答' });

    const sent = out[0];
    expect(sent?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(sent?.headers['x-api-key']).toBe('sk-ant-test');
    expect(sent?.headers['anthropic-version']).toBe('2023-06-01');
    expect(sent?.body['system']).toBe('你是助手');
  });

  it('出站：tool_use 块在 assistant、tool_result 以 user 回填、max_tokens 兜底存在', async () => {
    const out: Outbound[] = [];
    const p = providerReturning(json({ content: [], stop_reason: 'end_turn' }), out);
    await p.chat(history, { temperature: 0.2 });
    const messages = out[0]?.body['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(messages[0]?.role).toBe('user');
    expect(messages[1]?.role).toBe('assistant');
    expect(messages[1]?.content.find((b) => b['type'] === 'tool_use')).toMatchObject({ id: 'c1', name: 'web-fetch', input: { url: 'https://x.test' } });
    expect(messages[2]?.role).toBe('user');
    expect(messages[2]?.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'c1', content: '页面正文' });
    expect(out[0]?.body['max_tokens']).toBe(4096);
    expect(out[0]?.body['temperature']).toBe(0.2);
  });

  it('出站：工具声明走 input_schema；带 /v1 的 baseUrl 响亮拒绝', async () => {
    expect(() => new AnthropicProvider({ supportsVision: false, cacheControl: false,
      apiKey: 'k', model: 'm', baseUrl: 'https://gw.test/v1/',
      fetchImpl: async () => json({ content: [], stop_reason: 'end_turn' }),
    })).toThrow('不要带 /v1');
    const out: Outbound[] = [];
    const p = new AnthropicProvider({ supportsVision: false, cacheControl: false,
      apiKey: 'k', model: 'm', baseUrl: 'https://gw.test',
      fetchImpl: async (url, init) => {
        out.push({ url: String(url), headers: {}, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return json({ content: [], stop_reason: 'end_turn' });
      },
    });
    await p.chat([createMessage({ role: 'user', content: 'q' })], {
      tools: [{ name: 't1', description: 'd', parameters: { type: 'object' }, execute: async () => ({ ok: true, data: '' }) }],
    });
    expect(out[0]?.url).toBe('https://gw.test/v1/messages');
    expect(out[0]?.body['tools']).toEqual([{ name: 't1', description: 'd', input_schema: { type: 'object' } }]);
  });

  it('cacheControl 开启：system 转块并打 ephemeral 断点、最后一个工具也打断点', async () => {
    const out: Outbound[] = [];
    const p = new AnthropicProvider({ supportsVision: false,
      apiKey: 'k', model: 'm', baseUrl: 'https://api.anthropic.com', cacheControl: true,
      fetchImpl: async (url, init) => {
        out.push({ url: String(url), headers: {}, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return json({ content: [], stop_reason: 'end_turn' });
      },
    });
    await p.chat(history, {
      tools: [
        { name: 't1', description: 'd1', parameters: { type: 'object' }, execute: async () => ({ ok: true, data: '' }) },
        { name: 't2', description: 'd2', parameters: { type: 'object' }, execute: async () => ({ ok: true, data: '' }) },
      ],
    });
    expect(out[0]?.body['system']).toEqual([
      { type: 'text', text: '你是助手', cache_control: { type: 'ephemeral' } },
    ]);
    const tools = out[0]?.body['tools'] as Array<Record<string, unknown>>;
    expect(tools[0]).not.toHaveProperty('cache_control');
    expect(tools[1]).toHaveProperty('cache_control', { type: 'ephemeral' });
  });

  it('cacheControl 关闭（缺省）：system 仍是纯字符串、工具无断点', async () => {
    const out: Outbound[] = [];
    const p = providerReturning(json({ content: [], stop_reason: 'end_turn' }), out);
    await p.chat(history, {
      tools: [{ name: 't1', description: 'd', parameters: { type: 'object' }, execute: async () => ({ ok: true, data: '' }) }],
    });
    expect(out[0]?.body['system']).toBe('你是助手');
    const tools = out[0]?.body['tools'] as Array<Record<string, unknown>>;
    expect(tools[0]).not.toHaveProperty('cache_control');
  });

  it('入站：文本+调用混合、stop_reason 映射、usage 求和', async () => {
    const p = providerReturning(json({
      content: [
        { type: 'text', text: '先看' },
        { type: 'tool_use', id: 'u9', name: 'file-read', input: { filename: 'a.md' } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 40, output_tokens: 6 },
    }), []);
    const r = await p.chat(history);
    expect(r.message.content[0]).toMatchObject({ type: 'text', text: '先看' });
    expect(r.message.toolCalls).toEqual([{ id: 'u9', name: 'file-read', arguments: { filename: 'a.md' } }]);
    expect(r.finishReason).toBe('tool_calls');
    expect(r.usage).toEqual({ promptTokens: 40, completionTokens: 6, totalTokens: 46 });
  });

  it('入站：max_tokens 停止映射为 length；非 2xx 报错带厂商正文', async () => {
    const p = providerReturning(json({ content: [], stop_reason: 'max_tokens' }), []);
    expect((await p.chat(history)).finishReason).toBe('length');

    const bad = new AnthropicProvider({ supportsVision: false, cacheControl: false,
      apiKey: 'k', model: 'm', baseUrl: 'https://x.test',
      fetchImpl: async () => new Response('overloaded_error', { status: 529, statusText: 'Too Many' }),
    });
    await expect(bad.chat(history)).rejects.toThrow('529');
  });
});

describe('AnthropicProvider.chatStream（SSE 双行事件）', () => {
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","usage":{"input_tokens":12}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"web-search"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"天\\"}"}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n');

  it('文本增量原样出、调用块发号归并、usage 两段合并、收尾带映射原因', async () => {
    const p = providerReturning(new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }), []);
    const chunks = [];
    for await (const c of p.chatStream(history)) {chunks.push(c);}

    expect(chunks.filter((c) => c.type === 'text-delta')).toEqual([{ type: 'text-delta', delta: '你好' }]);
    const deltas = chunks.filter((c) => c.type === 'tool-call-delta');
    expect(deltas[0]).toMatchObject({ index: 0, id: 't1', name: 'web-search' });
    expect(deltas[1]).toMatchObject({ index: 0, argumentsDelta: '{"query":"天"}' });
    const usage = chunks.find((c) => c.type === 'usage');
    expect(usage?.type === 'usage' && usage.usage).toEqual({ promptTokens: 12, completionTokens: 5, totalTokens: 17 });
    expect(chunks.at(-1)).toEqual({ type: 'end', finishReason: 'tool_calls' });
  });

  it('流式请求体 stream:true 且带 Accept 头', async () => {
    const out: Outbound[] = [];
    const p = new AnthropicProvider({ supportsVision: false, cacheControl: false,
      apiKey: 'k', model: 'm', baseUrl: 'https://x.test',
      fetchImpl: async (url, init) => {
        out.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return new Response('data: {"type":"message_stop"}\n\n', { status: 200 });
      },
    });
    for await (const _c of p.chatStream([createMessage({ role: 'user', content: 'q' })])) { /* 抽干 */ }
    expect(out[0]?.body['stream']).toBe(true);
    expect(out[0]?.headers['accept']).toBe('text/event-stream');
  });
});
