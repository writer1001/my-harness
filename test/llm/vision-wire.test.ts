import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider } from '../../src/implementations/llm/index.js';
import { createMessage } from '../../src/implementations/session/index.js';
import type { Message } from '../../src/types/index.js';

interface WireBody {
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>;
}

const okResponse = (): Response => new Response(JSON.stringify({
  choices: [{ message: { content: '收到', tool_calls: null }, finish_reason: 'stop' }],
}), { status: 200, headers: { 'content-type': 'application/json' } });

/** 抓取发往 wire 的请求体（每项 = 一次 POST 的 JSON）。 */
function capturing(seen: WireBody[]): typeof fetch {
  return (async (_url: RequestInfo | URL, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)) as WireBody);
    return okResponse();
  }) as typeof fetch;
}

const IMAGE_MSG: Message = createMessage({
  role: 'user',
  content: [
    { type: 'text', text: '这张图里是什么？' },
    { type: 'image_url', imageUrl: { url: 'https://cdn.test/a.png', detail: 'high' } },
  ],
});

describe('多模态 wire 序列化（image_url）', () => {
  it('supportsVision=true：发多模态数组，图片 URL 与 detail 原样带过去', async () => {
    const seen: WireBody[] = [];
    const provider = new OpenAICompatibleProvider({
      name: 'vision', apiKey: 'k', model: 'vl', baseUrl: 'https://api.test/v1',
      supportsVision: true, fetchImpl: capturing(seen),
    });
    await provider.chat([IMAGE_MSG]);
    const content = seen[0]?.messages[0]?.content;
    expect(Array.isArray(content)).toBe(true);
    const parts = content as Array<Record<string, unknown>>;
    expect(parts[0]).toEqual({ type: 'text', text: '这张图里是什么？' });
    expect(parts[1]).toEqual({ type: 'image_url', image_url: { url: 'https://cdn.test/a.png', detail: 'high' } });
  });

  it('supportsVision=false（默认）：降级为文字占位，绝不发数组（文本模型会 400）', async () => {
    const seen: WireBody[] = [];
    const provider = new OpenAICompatibleProvider({ supportsVision: false,
      name: 'text-only', apiKey: 'k', model: 'chat', baseUrl: 'https://api.test/v1',
      fetchImpl: capturing(seen),
    });
    await provider.chat([IMAGE_MSG]);
    const content = seen[0]?.messages[0]?.content;
    expect(typeof content).toBe('string');
    expect(String(content)).toContain('[图片: https://cdn.test/a.png]');
    expect(String(content)).toContain('这张图里是什么？'); // 文本部分不丢
  });

  it('纯文本消息不受影响，仍是字符串 content', async () => {
    const seen: WireBody[] = [];
    const provider = new OpenAICompatibleProvider({
      name: 'v', apiKey: 'k', model: 'm', baseUrl: 'https://api.test/v1',
      supportsVision: true, fetchImpl: capturing(seen),
    });
    await provider.chat([createMessage({ role: 'user', content: '只有文字' })]);
    expect(seen[0]?.messages[0]?.content).toBe('只有文字');
  });

  it('带工具调用的 assistant 消息：tool_calls 与 content 并存不受影响', async () => {
    const seen: WireBody[] = [];
    const provider = new OpenAICompatibleProvider({
      name: 'v', apiKey: 'k', model: 'm', baseUrl: 'https://api.test/v1',
      supportsVision: false, fetchImpl: capturing(seen),
    });
    const withCall = createMessage({
      role: 'assistant', content: '先看这张图',
      toolCalls: [{ id: 'c1', name: 'file-info', arguments: { filename: 'a.png' } }],
    });
    await provider.chat([withCall]);
    const message = seen[0]?.messages[0];
    expect(message?.content).toBe('先看这张图');
    expect(message?.tool_calls).toHaveLength(1);
  });

  it('流式路径同样带多模态数组（chatStream 与 chat 共用序列化）', async () => {
    const seen: WireBody[] = [];
    const provider = new OpenAICompatibleProvider({
      name: 'v', apiKey: 'k', model: 'm', baseUrl: 'https://api.test/v1',
      supportsVision: true,
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        seen.push(JSON.parse(String(init?.body)) as WireBody);
        return new Response('data: [DONE]\n\n', {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        });
      }) as typeof fetch,
    });
    for await (const _chunk of provider.chatStream([IMAGE_MSG])) { void _chunk; }
    expect(Array.isArray(seen[0]?.messages[0]?.content)).toBe(true);
  });
});
