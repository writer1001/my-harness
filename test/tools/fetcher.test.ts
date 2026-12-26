/**
 * fetcher.test.ts —— 取回通道抽象
 *
 * 重点不在"能不能发请求"（那是 safeFetch 的事），而在分级策略的三条判据：谓词决定是否升级、
 * 升级失败时交回什么、取消能否打断整条链。全部注入假 fetcher，零网络零浏览器。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FETCH_TIMEOUT_MS, HttpFetcher, fetchTiered, type FetchContent, type PageFetcher,
} from '../../src/implementations/fetcher/index.js';

function content(over: Partial<FetchContent> = {}): FetchContent {
  return { ok: true, status: 200, finalUrl: 'https://x.test/a', body: '<html>ok</html>', contentType: 'text/html', channel: 'http', ...over };
}

/** 可编程的假通道：按队列返回结果，并记录被调用次数。 */
function fake(channel: 'http' | 'browser', results: Array<() => Promise<FetchContent | { ok: false; error: string }>>): PageFetcher & { calls: number } {
  const stub = {
    channel,
    calls: 0,
    async fetch(): Promise<FetchContent | { ok: false; error: string }> {
      stub.calls += 1;
      const next = results.shift();
      if (next === undefined) {throw new Error(`${channel} 通道队列耗尽`);}
      return next();
    },
    async close(): Promise<void> {},
  };
  return stub;
}

describe('fetchTiered（按谓词逐级升级）', () => {
  it('第一级就合用时不碰第二级（浏览器不该白起）', async () => {
    const http = fake('http', [async () => content({ body: '<div id="app">RENDERED</div>' })]);
    const browser = fake('browser', []);
    const r = await fetchTiered([http, browser], 'https://x.test/a', (c) => c.body.includes('RENDERED'));
    expect(r.ok).toBe(true);
    expect(r.tried).toEqual(['http']);
    expect(browser.calls).toBe(0);
  });

  it('不合用则升级，并如实记录走过哪几级', async () => {
    const http = fake('http', [async () => content({ body: '<div id="app"></div>' })]);
    const browser = fake('browser', [async () => content({ body: '<div id="app">RENDERED</div>', channel: 'browser' })]);
    const r = await fetchTiered([http, browser], 'https://x.test/a', (c) => c.body.includes('RENDERED'));
    expect(r.ok).toBe(true);
    expect(r.tried).toEqual(['http', 'browser']);
    if (r.ok) {expect(r.channel).toBe('browser');}
  });

  it('全都不合用：交回最后一级内容与通道记录，而不是编一个失败', async () => {
    const http = fake('http', [async () => content({ body: 'shell' })]);
    const browser = fake('browser', [async () => content({ body: 'still shell', channel: 'browser' })]);
    const r = await fetchTiered([http, browser], 'https://x.test/a', () => false);
    expect(r.ok).toBe(true);
    expect(r.tried).toEqual(['http', 'browser']);
    if (r.ok) {expect(r.body).toBe('still shell');}   // 让适配器自己解释"拿到了但不对"
  });

  it('某一级取回失败：继续下一级；全失败才报最后一次失败', async () => {
    const http = fake('http', [async () => ({ ok: false as const, error: 'Network Error: refused' })]);
    const browser = fake('browser', [async () => ({ ok: false as const, error: 'Render Error: timeout' })]);
    const r = await fetchTiered([http, browser], 'https://x.test/a', () => true);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toBe('Render Error: timeout');}   // 最后一级的原因更贴近用户看到的失败
    expect(r.tried).toEqual(['http', 'browser']);
  });

  it('进入前已取消：一发都不发', async () => {
    const ac = new AbortController();
    ac.abort();
    const http = fake('http', []);
    const r = await fetchTiered([http], 'https://x.test/a', () => true, { signal: ac.signal });
    expect(r.ok).toBe(false);
    expect(http.calls).toBe(0);
    expect(r.tried).toEqual([]);
  });
});

describe('HttpFetcher', () => {
  /** 用一个真 Response 喂假 fetch：走的是真 safeFetch，只把网络换掉。 */
  function stubFetch(status: number, body: string, headers: Record<string, string> = {}) {
    const seen: string[] = [];
    const impl = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(body, { status, headers });
    }) as typeof fetch;
    return { impl, seen };
  }

  it('返回原始正文、终态 URL 与内容类型', async () => {
    const { impl, seen } = stubFetch(200, '{"code":0}', { 'content-type': 'application/json' });
    const fetcher = new HttpFetcher({ fetchImpl: impl, viaProxy: false, defaultTimeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
    const r = await fetcher.fetch('https://api.test/x?a=1');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.body).toBe('{"code":0}');
      expect(r.contentType).toContain('application/json');
      expect(r.channel).toBe('http');
    }
    expect(seen).toHaveLength(1);
  });

  it('非 2xx 不报错而是交回状态：由适配器判断这算不算失败', async () => {
    const { impl } = stubFetch(412, '<html>blocked</html>');
    const r = await new HttpFetcher({ fetchImpl: impl, viaProxy: false, defaultTimeoutMs: DEFAULT_FETCH_TIMEOUT_MS }).fetch('https://api.test/x');
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.status).toBe(412);}
  });

  it('超体积闸门时报失败而不是截断（适配器解析半份 JSON 比失败更糟）', async () => {
    const { impl } = stubFetch(200, 'x'.repeat(4096), { 'content-type': 'text/plain' });
    const r = await new HttpFetcher({ fetchImpl: impl, maxBytes: 100, viaProxy: false, defaultTimeoutMs: DEFAULT_FETCH_TIMEOUT_MS }).fetch('https://api.test/x');
    expect(r.ok).toBe(false);
  });

  it('网络异常收敛成失败结果，不把异常抛给适配器', async () => {
    const impl = (async () => {throw new TypeError('fetch failed');}) as typeof fetch;
    const r = await new HttpFetcher({ fetchImpl: impl, viaProxy: false, defaultTimeoutMs: DEFAULT_FETCH_TIMEOUT_MS }).fetch('https://api.test/x');
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('fetch failed');}
  });

  it('内网目标在通道层就被拒（适配器不享有第二套 SSRF）', async () => {
    const { impl, seen } = stubFetch(200, 'secret');
    const r = await new HttpFetcher({ fetchImpl: impl, viaProxy: false, defaultTimeoutMs: DEFAULT_FETCH_TIMEOUT_MS }).fetch('http://127.0.0.1/admin');
    expect(r.ok).toBe(false);
    expect(seen).toHaveLength(0);
  });
});
