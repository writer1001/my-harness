/**
 * llm-endpoint.test.ts —— 端点拼接必须尊重 URL 结构
 *
 * 平台与网关常靠 ?api-version= 这类查询参数路由（评测地址也可能这么给）。旧的字符串相加会把
 * 路径拼到查询后面，表现为 404 或打到错误版本：地址读得通、请求却不照地址走，属最难归因的一类。
 */
import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider } from '../../src/implementations/llm/index.js';
import { createMessage } from '../../src/implementations/session/index.js';

function recorder(url: string): { provider: OpenAICompatibleProvider; captured: string[] } {
  const captured: string[] = [];
  const provider = new OpenAICompatibleProvider({ supportsVision: false,
    name: 't', apiKey: 'k', model: 'm', baseUrl: url,
    fetchImpl: (async (input: string | URL | Request) => {
      captured.push(String(input));
      return new Response(JSON.stringify({ choices: [{ message: { content: '好' }, finish_reason: 'stop' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch,
  });
  return { provider, captured };
}

const history = [createMessage({ role: 'user', content: 'hi' })];

describe('端点拼接', () => {
  it('查询串留在查询位，路径落在它之前', async () => {
    const { provider, captured } = recorder('https://gw.test/v1?api-version=2026-12');
    await provider.chat(history);
    expect(captured).toEqual(['https://gw.test/v1/chat/completions?api-version=2026-12']);
    expect(new URL(captured[0] ?? '').pathname).toBe('/v1/chat/completions');
  });

  it('流式同样走结构化拼接', async () => {
    const { provider, captured } = recorder('https://gw.test/v1?tenant=7');
    for await (const _chunk of provider.chatStream(history)) {void _chunk;}
    expect(captured).toEqual(['https://gw.test/v1/chat/completions?tenant=7']);
  });

  it('无查询与带尾斜杠的地址保持原行为', async () => {
    for (const base of ['https://api.deepseek.com', 'https://api.deepseek.com/']) {
      const { provider, captured } = recorder(base);
      await provider.chat(history);
      expect(captured).toEqual(['https://api.deepseek.com/chat/completions']);
    }
  });
});
