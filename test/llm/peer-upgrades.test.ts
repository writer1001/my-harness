/**
 * peer-upgrades.test.ts —— 对标前三名后补齐的七项能力的契约测试
 *
 * 覆盖：LLM 重试、无工具收束、工具配额回执、URL 归一化去重、检索自适应路由、
 * focus 摘录、以及 /models 探测失败不回退。逐项硬编码判分启发不在测试范围内。
 */
import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider } from '../../src/implementations/llm/openai-compatible.js';
import {
  isRetryableError, isRetryableStatus, parseRetryAfter, retryDelayMs,
} from '../../src/implementations/llm/retry.js';
import { CallBudget, budgetNotice } from '../../src/implementations/tools/support/call-budget.js';
import { dedupeByUrl, urlKey } from '../../src/utils/url-key.js';
import { SearchRouter } from '../../src/implementations/tools/web/search/search-router.js';
import { FallbackSearchProvider, type SearchBackend } from '../../src/implementations/tools/web/search/fallback-provider.js';
import { SearchTool } from '../../src/implementations/tools/web/search/search-tool.js';
import { extractRelevant } from '../../src/implementations/tools/web/relevant-excerpt.js';
import type { SearchProvider, SearchProviderResult } from '../../src/implementations/tools/web/search/search-provider.js';
import { loadConfig } from '../../src/config/loader.js';
import { benchScopedConfig } from '../../src/bench/run-bench.js';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OK_BODY = JSON.stringify({
  choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
});

function jsonResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

describe('模型请求重试', () => {
  it('可重试状态码重发，最终成功', async () => {
    const doFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse('busy', 503))
      .mockResolvedValueOnce(jsonResponse(OK_BODY));
    const provider = new OpenAICompatibleProvider({ supportsVision: false,
      name: 'test', apiKey: 'k', model: 'm', baseUrl: 'https://api.test', fetchImpl: doFetch, maxRetries: 2,
    });
    const result = await provider.chat([{ id: '1', role: 'user', content: [{ type: 'text', text: 'q' }], createdAt: 0 }]);
    expect(result.message.content).toEqual([{ type: 'text', text: 'done' }]);
    expect(doFetch).toHaveBeenCalledTimes(2);
  });

  it('4xx 不重试，取消不重试，网络故障才重试', async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse('bad key', 401));
    const provider = new OpenAICompatibleProvider({ supportsVision: false,
      name: 'test', apiKey: 'k', model: 'm', baseUrl: 'https://api.test', fetchImpl: doFetch, maxRetries: 3,
    });
    await expect(provider.chat([])).rejects.toThrow('401');
    expect(doFetch).toHaveBeenCalledTimes(1);

    expect(isRetryableStatus(408)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(502)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
    expect(isRetryableStatus(401)).toBe(false);
    expect(isRetryableError(new TypeError('fetch failed'))).toBe(true);
    expect(isRetryableError(new Error('bad request'))).toBe(false);
    const aborted = new AbortController();
    aborted.abort();
    expect(isRetryableError(new TypeError('fetch failed'), aborted.signal)).toBe(false);
  });

  it('重试退避尊重 Retry-After 且有上限', () => {
    expect(parseRetryAfter('2')).toBe(2_000);
    expect(parseRetryAfter('nonsense')).toBe(0);
    expect(retryDelayMs(0, '30')).toBeLessThanOrEqual(8_000);
    expect(retryDelayMs(0, '30')).toBeGreaterThanOrEqual(500);
  });
});

describe('工具级预算回执', () => {
  it('配额内放行，用尽后返回 [budget] 且不再执行', () => {
    const budget = new CallBudget({ limit: 2, action: '网页抓取', advice: '基于已有证据作答' });
    expect(budget.exhausted()).toBe(false);
    budget.consume();
    expect(budget.notice()).toBeUndefined();
    budget.consume();
    expect(budget.exhausted()).toBe(true);
    expect(budget.notice()).toContain('[budget]');
    expect(budget.notice()).toContain('2 次配额');
    expect(budgetNotice('检索', 3, '基于已有证据作答')).toContain('基于已有证据作答');
  });
});

describe('URL 归一化去重', () => {
  it('片段、默认端口、跟踪参数视为同一页', () => {
    expect(urlKey('https://example.com/a#top')).toBe(urlKey('https://example.com:443/a'));
    expect(urlKey('https://example.com/a?utm_source=x&id=1')).toBe(urlKey('https://example.com/a?id=1'));
    expect(urlKey('https://example.com/a?id=1')).not.toBe(urlKey('https://example.com/a?id=2'));
    expect(urlKey('mailto:a@b.c')).toBeUndefined();
    const items = [{ url: 'https://a.test/p#1' }, { url: 'https://a.test/p?utm_medium=x' }, { url: 'https://b.test/p' }];
    expect(dedupeByUrl(items, (item) => item.url).map((item) => item.url)).toEqual([
      'https://a.test/p#1', 'https://b.test/p',
    ]);
  });

  it('web-search 输出按归一化 URL 去重', async () => {
    const provider: SearchProvider = {
      name: 'mock',
      async search(query): Promise<SearchProviderResult> {
        return {
          query,
          results: [
            { title: 'A', url: 'https://a.test/p#1', snippet: 's1' },
            { title: 'A copy', url: 'https://a.test:443/p?utm_source=x', snippet: 's2' },
            { title: 'B', url: 'https://b.test/p', snippet: 's3' },
          ],
        };
      },
    };
    const tool = new SearchTool({ provider, maxCalls: 0 });
    const result = await tool.execute({ query: 'q' }, { sessionId: 's' });
    expect(result.ok).toBe(true);
    expect(result.ok && result.data.match(/\[/g)?.length).toBe(2);
  });
});

describe('检索后端自适应路由', () => {
  it('抓取命中给对应后端加分，403 故障开长冷却', () => {
    let now = 1_000_000;
    const router = new SearchRouter({ now: () => now });
    router.recordSearch({ provider: 'serper', sources: ['https://a.test/p#1'], latencyMs: 100 });
    router.recordSearch({ provider: 'tavily', sources: ['https://b.test/p'], latencyMs: 100 });
    // 用等价 URL 归因：归一化保证检索与抓取说同一种话
    router.recordFetch(['https://a.test/p?utm_source=x']);
    expect(router.rank(['serper', 'tavily'])).toEqual(['serper', 'tavily']);
    router.recordSearch({ provider: 'serper', sources: [], latencyMs: 100, error: Object.assign(new Error('denied'), { status: 403 }) });
    expect(router.active(['serper', 'tavily'])).toEqual(['tavily']);
    now += 5 * 60_000 + 1;
    expect(router.active(['serper', 'tavily'])).toEqual(['serper', 'tavily']);
  });

  it('FallbackSearchProvider 接 router 后按评分重排并记录检索', async () => {
    const router = new SearchRouter({ now: () => 1_000_000 });
    const make = (name: string): SearchProvider => ({
      name,
      async search(query): Promise<SearchProviderResult> {
        return { query, results: [{ title: name, url: `https://${name}.test/p`, snippet: '' }] };
      },
    });
    const backends: readonly SearchBackend[] = [
      { provider: make('slow') }, { provider: make('good') },
    ];
    router.recordSearch({ provider: 'slow', sources: [], latencyMs: 100, error: new Error('timeout') });
    router.recordSearch({ provider: 'good', sources: ['https://good.test/p'], latencyMs: 10 });
    router.recordFetch(['https://good.test/p']);
    const chain = new FallbackSearchProvider({ backends, router });
    const result = await chain.search('q', { maxResults: 3 });
    expect(result.source).toBe('good');
  });
});

describe('focus 摘录', () => {
  it('按 focus 抽取相关句并按原文顺序返回', () => {
    const body = '第一段是无关背景介绍。\n2025 年公司营收为 128 亿元，同比增长 12%。\n第二段仍是无关内容。\n其中华东区贡献 48 亿元。';
    const out = extractRelevant(body, '营收 华东区');
    expect(out).toContain('128 亿元');
    expect(out).toContain('48 亿元');
    expect(out.indexOf('128 亿元')).toBeLessThan(out.indexOf('48 亿元'));
    expect(out).not.toContain('无关背景介绍');
    expect(out.length).toBeLessThanOrEqual(1_200);
    expect(extractRelevant(body, undefined, 20).length).toBeLessThanOrEqual(21);
  });
});

describe('配置旋钮与模型探测口径', () => {
  it('bench.model 探测失败不回退的日常配置名已从 loader 移除到显式报错口径', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'peer-up-'));
    try {
      await writeFile(join(dir, 'config.json'), JSON.stringify({
        profile: 'spider', traceDir: 'traces',
        defaults: { maxTurns: 4, temperature: 0.2, topP: 1, maxTokens: 1024, toolFreshTurns: 1 },
        llmProviders: [{ type: 'openai-chat', baseUrl: 'https://x.test', model: 'deepseek-chat', apiKey: '' }],
      }), 'utf8');
      const cfg = await loadConfig(join(dir, 'config.json'));
      expect(cfg.bench.model).toBeUndefined();
      expect(cfg.bench.maxWebFetchCalls).toBe(6);
      expect(cfg.bench.maxWebSearchCalls).toBe(12);
      // S1：日常配额必须是 0（不限），benchScopedConfig 才注入题内值。
      expect(cfg.webFetchQuota).toBe(0);
      expect(cfg.webSearchQuota).toBe(0);
      const scoped = benchScopedConfig(cfg, join(dir, 'task'));
      expect(scoped.webFetchQuota).toBe(6);
      expect(scoped.webSearchQuota).toBe(12);
      expect(cfg.webFetchQuota).toBe(0); // 注入不可变：原配置不被改写
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('S2：旧配置键 search.apiKey / search.serperKey 响亮拒绝，不静默降级', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'peer-up-'));
    try {
      const base = {
        profile: 'spider', traceDir: 'traces',
        defaults: { maxTurns: 4, temperature: 0.2, topP: 1, maxTokens: 1024, toolFreshTurns: 1 },
        llmProviders: [{ type: 'openai-chat', baseUrl: 'https://x.test', model: 'm', apiKey: '' }],
      };
      for (const legacy of ['apiKey', 'serperKey']) {
        await writeFile(join(dir, 'config.json'), JSON.stringify({
          ...base, search: { [legacy]: 'old-key' },
        }), 'utf8');
        await expect(loadConfig(join(dir, 'config.json'))).rejects.toThrow(`search.${legacy}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
