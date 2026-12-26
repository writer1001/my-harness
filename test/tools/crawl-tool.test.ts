import { describe, expect, it } from 'vitest';
import { CrawlTool } from '../../src/implementations/tools/web/crawl-tool.js';

const ctx = { sessionId: 'test' };

function toolWith(payload: unknown, status = 200): CrawlTool {
  return new CrawlTool({
    apiKey: 'tvly-test',
    fetchImpl: (async () => new Response(JSON.stringify(payload), {
      status, headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch,
  });
}

describe('CrawlTool（web-crawl，Tavily 后端）', () => {
  it('缺 Key 构造期抛错', () => {
    expect(() => new CrawlTool({ apiKey: '  ' })).toThrow('配置错误');
  });

  it('crawl 模式排版页面清单并截断超长正文', async () => {
    const tool = toolWith({
      results: [
        { url: 'https://a.test/1', raw_content: 'x'.repeat(2500) },
        { url: 'https://a.test/2', raw_content: '短内容' },
      ],
      failed: [{ url: 'https://a.test/3' }],
    });
    const result = await tool.execute({ url: 'https://a.test', mode: 'crawl' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('===== [1] https://a.test/1 =====');
      expect(result.data).toContain('[本页已截断');
      expect(result.data).toContain('短内容');
      expect(result.data).toContain('另有 1 页抓取失败');
    }
  });

  it('map 模式输出 URL 清单与下一步提示', async () => {
    const tool = toolWith({ results: ['https://a.test/docs/1', 'https://a.test/blog'] });
    const result = await tool.execute({ url: 'https://a.test', mode: 'map' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('- https://a.test/docs/1');
      expect(result.data).toContain('mode=crawl');
    }
  });

  it('非 2xx 返回 API 错误', async () => {
    const tool = new CrawlTool({
      apiKey: 'tvly-test',
      fetchImpl: (async () => new Response('quota exceeded', { status: 432 })) as typeof fetch,
    });
    const result = await tool.execute({ url: 'https://a.test' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('432');}
  });

  it('响应形状不符 Zod → 明确报错', async () => {
    const tool = toolWith({ unexpected: true });
    const result = await tool.execute({ url: 'https://a.test' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('意外的 crawl 响应形状');}
  });

  it('非法参数被 Zod 拒绝', async () => {
    const tool = toolWith({ results: [] });
    const result = await tool.execute({ url: 'https://a.test', mode: 'teleport' }, ctx);
    expect(result.ok).toBe(false);
  });
});
