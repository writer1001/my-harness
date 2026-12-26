/**
 * search-fallback.test.ts —— 检索兜底链的判定
 *
 * 要钉的不是"能不能搜到"，而是**什么时候该换家、什么时候不该再试**：
 * 限时评测里，一次失败的检索如果被兜底拖成两次完整超时，代价比换后端省下的还大。
 * 全部走 fetchImpl 桩与假 provider，不碰真实网络（真网络的形态由 bench-egress 那类进程级测试管）。
 */
import { describe, expect, it } from 'vitest';
import {
  DuckDuckgoSearchProvider,
  FallbackSearchProvider,
  SerperSearchProvider,
  createSearchProvider,
  type SearchProvider,
  type SearchProviderOptions,
  type SearchProviderResult,
} from '../../src/implementations/tools/web/search/index.js';
import { DEFAULT_SEARCH_ORDER } from '../../src/implementations/tools/web/search/factory.js';

function stub(name: string, out: 'ok' | 'empty' | 'throw', seen?: SearchProviderOptions[]): SearchProvider {
  return {
    name,
    async search(query: string, options: SearchProviderOptions): Promise<SearchProviderResult> {
      seen?.push(options);
      if (out === 'throw') {throw new Error(`${name} 挂了`);}
      return out === 'empty'
        ? { query, results: [] }
        : { query, results: [{ title: `${name} 的结果`, url: `https://${name}.test/x`, snippet: '摘要' }] };
    },
  };
}

describe('FallbackSearchProvider：换家与止损', () => {
  it('第一家成功即停，不再问第二家（省时间也省额度）', async () => {
    const calls: string[] = [];
    const chain = new FallbackSearchProvider({
      backends: [
        { provider: { ...stub('a', 'ok'), async search(q, o) {calls.push('a'); return stub('a', 'ok').search(q, o);} } },
        { provider: { ...stub('b', 'ok'), async search(q, o) {calls.push('b'); return stub('b', 'ok').search(q, o);} } },
      ],
    });
    const result = await chain.search('问题', { maxResults: 3 });
    expect(calls).toEqual(['a']);
    expect(result.source).toBe('a');
    expect(chain.name).toBe('a→b');
  });

  it('抛错与 0 条都算没帮上忙，换下一家并标注来源', async () => {
    const notes: string[] = [];
    const chain = new FallbackSearchProvider({
      backends: [{ provider: stub('a', 'throw') }, { provider: stub('b', 'empty') }, { provider: stub('c', 'ok') }],
      onFallback: (t) => {notes.push(t);},
    });
    const result = await chain.search('q', { maxResults: 3 });
    expect(result.source).toBe('c');
    expect(notes).toEqual(['检索降级到 c（前面 2 家未成）']);
  });

  it('全部失败时把每一家的死因都带上（"没网"与"额度用尽"处置不同）', async () => {
    const chain = new FallbackSearchProvider({ backends: [{ provider: stub('a', 'throw') }, { provider: stub('b', 'empty') }] });
    await expect(chain.search('q', { maxResults: 3 })).rejects.toThrow(/a：a 挂了.*b：0 条结果/s);
  });

  it('剩余预算不够一次最小尝试就直接收手（开了也会被硬顶掐掉，白等）', async () => {
    const opts: SearchProviderOptions[] = [];
    const chain = new FallbackSearchProvider({ backends: [{ provider: stub('a', 'throw') }, { provider: stub('b', 'ok', opts) }] });
    await expect(chain.search('q', { maxResults: 3, deadlineAtMs: Date.now() + 300 })).rejects.toThrow('不足以再试一家');
    expect(opts).toHaveLength(0); // 两家都没起跑
  });

  it('外层已取消：不吞成"检索失败"，直接把取消交回', async () => {
    const controller = new AbortController();
    controller.abort();
    const chain = new FallbackSearchProvider({ backends: [{ provider: stub('a', 'ok') }, { provider: stub('b', 'ok') }] });
    await expect(chain.search('q', { maxResults: 3, signal: controller.signal })).rejects.toThrow('检索已取消');
  });

  it('空链在构造期就拒：配置错不该拖到第一次检索', () => {
    expect(() => new FallbackSearchProvider({ backends: [] })).toThrow(/至少需要一个可用检索后端/);
  });

  it('连续两次出口故障即止损：第三家不再尝试（回归：同一条死代理烧两次完整超时）', async () => {
    const calls: string[] = [];
    const timeout = (name: string): SearchProvider => ({
      name,
      async search(): Promise<SearchProviderResult> {
        calls.push(name);
        throw new Error(`${name}：The operation was aborted due to timeout`);
      },
    });
    const chain = new FallbackSearchProvider({
      backends: [{ provider: timeout('a') }, { provider: timeout('b') }, { provider: stub('c', 'ok') }],
    });
    await expect(chain.search('q', { maxResults: 3 })).rejects.toThrow(/出口连续故障/);
    expect(calls).toEqual(['a', 'b']); // c 没起跑，省下一个完整超时窗口
  });

  it('TLS 握手瞬断时同后端重试一次：首次失败第二次成功，仍标原后端', async () => {
    let attempts = 0;
    const notes: string[] = [];
    const flaky: SearchProvider = {
      name: 'serper',
      async search(query: string): Promise<SearchProviderResult> {
        attempts += 1;
        if (attempts === 1) {
          const error = new Error('fetch failed') as Error & { cause?: unknown };
          error.cause = new Error('Client network socket disconnected before secure TLS connection was established');
          throw error;
        }
        return { query, results: [{ title: 'ok', url: 'https://serper.test/x', snippet: 's' }] };
      },
    };
    const chain = new FallbackSearchProvider({
      backends: [{ provider: flaky }, { provider: stub('b', 'ok') }],
      onFallback: (t) => {notes.push(t);},
    });
    const result = await chain.search('q', { maxResults: 3 });
    expect(result.source).toBe('serper');
    expect(attempts).toBe(2);
    expect(notes).toContain('serper TLS 瞬断，重试一次');
  });

  it('TLS 瞬断重试后仍失败：累计为一次后端失败并继续换家', async () => {
    const calls: string[] = [];
    const flaky = (name: string): SearchProvider => ({
      name,
      async search(): Promise<SearchProviderResult> {
        calls.push(name);
        const error = new Error('fetch failed') as Error & { cause?: unknown };
        error.cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        throw error;
      },
    });
    const chain = new FallbackSearchProvider({
      backends: [{ provider: flaky('a') }, { provider: stub('b', 'ok') }],
    });
    const result = await chain.search('q', { maxResults: 3 });
    expect(result.source).toBe('b');
    expect(calls).toEqual(['a', 'a']);
  });

  it('额度/服务类错误不触发出口止损：照常换家直到成功', async () => {
    const calls: string[] = [];
    const quota = (name: string): SearchProvider => ({
      name,
      async search(): Promise<SearchProviderResult> {
        calls.push(name);
        throw new Error(`${name}：quota exceeded`);
      },
    });
    const chain = new FallbackSearchProvider({
      backends: [{ provider: quota('a') }, { provider: quota('b') }, { provider: stub('c', 'ok') }],
    });
    const result = await chain.search('q', { maxResults: 3 });
    expect(result.source).toBe('c');
    expect(calls).toEqual(['a', 'b']);
  });
});

describe('createSearchProvider：按凭据组装顺序', () => {
  it('只有 Tavily：链为 tavily→duckduckgo（DuckDuckGo 免 Key 排在最后）', () => {
    const provider = createSearchProvider({ keys: { tavily: 'tvly-x' } });
    expect(provider.name).toBe('tavily→duckduckgo');
  });

  it('两家 Key 都有：按缺省顺序 serper 领先', () => {
    expect(createSearchProvider({ keys: { tavily: 'tvly-x', serper: 'sp-y' } }).name)
      .toBe(['serper', 'tavily', 'duckduckgo'].join('→'));
  });

  it('显式 order 生效，缺凭据的条目被跳过', () => {
    expect(createSearchProvider({ keys: { serper: 'sp-y' }, order: ['tavily', 'serper', 'duckduckgo'] }).name)
      .toBe('serper→duckduckgo');
  });

  it('一个后端都建不起来 = 装配期报错（与单后端时代同形）', () => {
    expect(() => createSearchProvider({ keys: { tavily: '  ' }, order: ['tavily'] })).toThrow(/配置错误：未提供检索 Key/);
  });

  it('缺省顺序与契约层的取值汇一致（漂移即失败）', () => {
    expect(DEFAULT_SEARCH_ORDER).toEqual(['serper', 'tavily', 'duckduckgo']);
  });
});

/** 两家新后端的线上形状与卫生：Key 不进 URL、跳转链接要还原、异常页不冒充"没结果"。 */
describe('Serper / DuckDuckGo 后端', () => {
  it('Serper：Key 走请求头，结果与日期映射到规范化字段', async () => {
    let captured: { url: string; init: RequestInit } | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), init: init ?? {} };
      return new Response(JSON.stringify({
        organic: [{ title: '标题', link: 'https://a.test/1', snippet: '摘要', date: '2026-01-02' }, { link: '' }, { title: '无链接项' }],
        answerBox: { answer: '直接答案' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const result = await new SerperSearchProvider({ apiKey: 'serper-secret', fetchImpl })
      .search('q', { maxResults: 5 });
    expect(captured?.url).toBe('https://google.serper.dev/search');
    expect((captured?.init.headers as Record<string, string>)['X-API-KEY']).toBe('serper-secret');
    expect(captured?.url).not.toContain('serper-secret'); // 凭据不进 URL：日志与轨迹都会念它
    expect(result.results).toEqual([{ title: '标题', url: 'https://a.test/1', snippet: '摘要', publishedDate: '2026-01-02' }]);
    expect(result.answer).toBe('直接答案');
  });

  it('Serper 报错不回显请求头里的 Key', async () => {
    const fetchImpl = (async () => new Response('invalid api key', { status: 403, statusText: 'Forbidden' })) as unknown as typeof fetch;
    const provider = new SerperSearchProvider({ apiKey: 'serper-secret', fetchImpl });
    await expect(provider.search('q', { maxResults: 3 })).rejects.toThrow(/HTTP 403/);
    await expect(provider.search('q', { maxResults: 3 })).rejects.not.toThrow('serper-secret');
  });

  it('DuckDuckGo：uddg 跳转还原、非 http(s) 与自家页丢弃', async () => {
    const html = `<div class="result"><a class="result__a" href="/l/?uddg=https%3A%2F%2Freal.test%2Fpage">真结果</a><div class="result__snippet">摘要一</div></div>
      <div class="result"><a class="result__a" href="/l/?uddg=javascript%3Aalert(1)">坏协议</a></div>
      <div class="result"><a class="result__a" href="https://duckduckgo.com/feedback">自家页</a></div>
      <div class="result result--ad"><a class="result__a" href="https://ad.test">广告</a></div>`;
    const fetchImpl = (async () => new Response(html, { status: 200 })) as unknown as typeof fetch;
    const result = await new DuckDuckgoSearchProvider({ fetchImpl }).search('q', { maxResults: 5 });
    expect(result.results).toEqual([{ title: '真结果', url: 'https://real.test/page', snippet: '摘要一' }]);
  });

  it('DuckDuckGo 人机校验页报错，而不是交回 0 条让模型以为"搜不到"', async () => {
    const fetchImpl = (async () => new Response('<html>Anomaly Detected</html>', { status: 200 })) as unknown as typeof fetch;
    await expect(new DuckDuckgoSearchProvider({ fetchImpl }).search('q', { maxResults: 5 }))
      .rejects.toThrow(/校验页|限流/);
  });
});
