/**
 * wire-gemini.test.ts —— Gemini 方言的双向映射钉桩
 *
 * 钉四个方言差异点：模型名进 URL 路径、assistant 叫 model、system 走
 * systemInstruction、functionCall/functionResponse 与领域 id/name 的对照表。
 */
import { describe, expect, it } from 'vitest';
import { GeminiProvider } from '../../src/implementations/llm/gemini-provider.js';
import { createMessage } from '../../src/implementations/session/index.js';
import type { Message } from '../../src/types/index.js';

interface Outbound { url: string; headers: Record<string, string>; body: Record<string, unknown> }

function providerReturning(response: Response, out: Outbound[]): GeminiProvider {
  return new GeminiProvider({ supportsVision: false,
    apiKey: 'gk-test',
    model: 'gemini-test',
    baseUrl: 'https://generativelanguage.googleapis.com',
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
  createMessage({ role: 'system', content: '规则' }),
  createMessage({ role: 'user', content: '读文件' }),
  createMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'a1', name: 'file-read', arguments: { filename: 'x.md' } }] }),
  createMessage({ role: 'tool', content: [{ type: 'tool_result', toolCallId: 'a1', content: '内容', isError: true }], toolCallId: 'a1' }),
  createMessage({ role: 'assistant', content: '读完了' }),
];

describe('GeminiProvider.chat（阻塞）', () => {
  it('出站：URL 带模型名与 generateContent、鉴权头、systemInstruction、model 角色', async () => {
    const out: Outbound[] = [];
    const p = providerReturning(json({ candidates: [{ content: { parts: [{ text: '好' }] }, finishReason: 'STOP' }] }), out);
    const r = await p.chat(history);
    expect(r.message.content[0]).toMatchObject({ type: 'text', text: '好' });

    const sent = out[0];
    expect(sent?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
    expect(sent?.headers['x-goog-api-key']).toBe('gk-test');
    expect(sent?.body['systemInstruction']).toEqual({ parts: [{ text: '规则' }] });

    const contents = sent?.body['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents.map((c) => c.role)).toEqual(['user', 'model', 'user', 'model']);
    expect(contents[1]?.parts[0]?.['functionCall']).toMatchObject({ name: 'file-read', id: 'a1', args: { filename: 'x.md' } });
  });

  it('出站：functionResponse 用 id 反查出函数名，错误走 error 字段', async () => {
    const out: Outbound[] = [];
    const p = providerReturning(json({ candidates: [] }), out);
    await p.chat(history);
    const contents = out[0]?.body['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents[2]?.parts[0]?.['functionResponse']).toMatchObject({
      name: 'file-read', id: 'a1', response: { error: '内容' },
    });
  });

  it('入站：functionCall 还原调用并覆盖收尾原因；usageMetadata 映射', async () => {
    const p = providerReturning(json({
      candidates: [{ content: { parts: [
        { text: '先' },
        { functionCall: { id: 'z9', name: 'web-search', args: { query: '天气' } } },
      ] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2, totalTokenCount: 11 },
    }), []);
    const r = await p.chat(history);
    expect(r.message.toolCalls).toEqual([{ id: 'z9', name: 'web-search', arguments: { query: '天气' } }]);
    expect(r.finishReason).toBe('tool_calls');
    expect(r.usage).toEqual({ promptTokens: 9, completionTokens: 2, totalTokens: 11 });
  });

  it('入站：MAX_TOKENS→length、SAFETY→content_filter；图片一律占位', async () => {
    const base = (parts: unknown[], finish: string) => json({ candidates: [{ content: { parts }, finishReason: finish }] });
    expect((await providerReturning(base([], 'MAX_TOKENS'), []).chat(history)).finishReason).toBe('length');
    expect((await providerReturning(base([], 'SAFETY'), []).chat(history)).finishReason).toBe('content_filter');

    const out: Outbound[] = [];
    await providerReturning(json({ candidates: [] }), out)
      .chat([createMessage({ role: 'user', content: [{ type: 'image_url', imageUrl: { url: 'https://img.test/a.png' } }] })]);
    const contents = out[0]?.body['contents'] as Array<{ parts: Array<{ text?: string }> }>;
    expect(contents[0]?.parts[0]?.text).toContain('[图片: https://img.test/a.png]');
  });

  it('出站：generationConfig 与 functionDeclarations；工具声明同源 parameters', async () => {
    const out: Outbound[] = [];
    await providerReturning(json({ candidates: [] }), out).chat(
      [createMessage({ role: 'user', content: 'q' })],
      { temperature: 0.5, maxTokens: 128, tools: [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true, data: '' }) }] },
    );
    expect(out[0]?.body['generationConfig']).toEqual({ temperature: 0.5, maxOutputTokens: 128 });
    expect(out[0]?.body['tools']).toEqual([{ functionDeclarations: [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} } }] }]);
  });
});

describe('GeminiProvider.chatStream（alt=sse）', () => {
  const sse = [
    'data: {"candidates":[{"content":{"parts":[{"text":"第一段"}]}}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":1,"totalTokenCount":5}}',
    '',
    'data: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"s1","name":"list-dir","args":{}}}]}}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":3,"totalTokenCount":7}}',
    '',
    'data: {"candidates":[{"finishReason":"STOP"}]}',
    '',
  ].join('\n');

  it('分块文本照发、调用整段一槽、收尾转 tool_calls、URL 是 stream 端点', async () => {
    const out: Outbound[] = [];
    const p = new GeminiProvider({ supportsVision: false,
      apiKey: 'k', model: 'g', baseUrl: 'https://x.test',
      fetchImpl: async (url, init) => {
        out.push({ url: String(url), headers: {}, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return new Response(sse, { status: 200 });
      },
    });
    const chunks = [];
    for await (const c of p.chatStream([createMessage({ role: 'user', content: 'q' })])) {chunks.push(c);}

    expect(out[0]?.url).toContain(':streamGenerateContent?alt=sse');
    expect(chunks.filter((c) => c.type === 'text-delta')).toEqual([{ type: 'text-delta', delta: '第一段' }]);
    const deltas = chunks.filter((c) => c.type === 'tool-call-delta');
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ index: 0, id: 's1', name: 'list-dir', argumentsDelta: '{}' });
    expect(chunks.at(-1)).toEqual({ type: 'end', finishReason: 'tool_calls' });
  });
});
