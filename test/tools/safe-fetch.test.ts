import { describe, expect, it } from 'vitest';
import { FetchPolicyError, safeFetch } from '../../src/implementations/tools/support/safe-fetch.js';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';

/**
 * 依序吐出预置响应的假 fetch；记录实际请求过的 URL 与当时的请求头。
 * setCookies 里的条目按原样作为 Set-Cookie 头返回（数组即多条）。
 */
function stubFetch(steps: Array<{ status: number; location?: string; setCookies?: readonly string[]; url?: string }>) {
  const seen: string[] = [];
  const headers: Array<Record<string, string>> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(String(input));
    headers.push(typeof init?.headers === 'object' && init.headers !== null && !(init.headers instanceof Headers)
      ? { ...init.headers as Record<string, string> }
      : {});
    const step = steps.shift();
    if (step === undefined) {throw new Error('stub fetch 步骤耗尽');}
    const out: [string, string][] = [];
    if (step.location !== undefined) {out.push(['location', step.location]);}
    for (const cookie of step.setCookies ?? []) {out.push(['set-cookie', cookie]);}
    return new Response('', { status: step.status, headers: out, ...(step.url !== undefined ? { url: step.url } : {}) });
  }) as typeof fetch;
  return { impl, seen, headers };
}

describe('safeFetch（SSRF 逐跳校验）', () => {
  it('普通 200 直接透传', async () => {
    const { impl, seen } = stubFetch([{ status: 200 }]);
    const res = await safeFetch('http://8.8.8.8/page', { method: 'GET' }, { viaProxy: false, fetchImpl: impl });
    expect(res.status).toBe(200);
    expect(seen).toEqual(['http://8.8.8.8/page']);
  });

  it('跟随到公网地址的重定向', async () => {
    const { impl, seen } = stubFetch([{ status: 302, location: 'http://8.8.8.8/final' }, { status: 200 }]);
    const res = await safeFetch('http://8.8.8.8/start', { method: 'GET' }, { viaProxy: false, fetchImpl: impl });
    expect(res.status).toBe(200);
    expect(seen).toEqual(['http://8.8.8.8/start', 'http://8.8.8.8/final']);
  });

  it('重定向指向内网 → 拒绝，且该跳根本不发请求', async () => {
    const { impl, seen } = stubFetch([{ status: 302, location: 'http://127.0.0.1/secret' }]);
    await expect(safeFetch('http://8.8.8.8/start', { method: 'GET' }, { viaProxy: false, fetchImpl: impl }))
      .rejects.toThrow(FetchPolicyError);
    expect(seen).toEqual(['http://8.8.8.8/start']);
  });

  it('重定向链超过上限 → 拒绝', async () => {
    const steps = Array.from({ length: 10 }, () => ({ status: 302, location: 'http://8.8.8.8/loop' }));
    const { impl } = stubFetch(steps);
    await expect(safeFetch('http://8.8.8.8/start', { method: 'GET' }, { viaProxy: false, fetchImpl: impl, maxRedirects: 3 }))
      .rejects.toThrow('redirect chain exceeds 3 hops');
  });

  it('拒绝非 http(s) 协议', async () => {
    const { impl } = stubFetch([{ status: 200 }]);
    await expect(safeFetch('file:///etc/passwd', { method: 'GET' }, { viaProxy: false, fetchImpl: impl }))
      .rejects.toThrow('unsupported protocol');
  });

  it('相对/坏 URL → 拒绝', async () => {
    const { impl } = stubFetch([{ status: 200 }]);
    await expect(safeFetch('not-a-url', { method: 'GET' }, { viaProxy: false, fetchImpl: impl }))
      .rejects.toThrow('absolute URL');
  });
});

describe('safeFetch 的逐跳会话头', () => {
  it('入口页下发的游客 cookie，下一跳同域请求就带上', async () => {
    const { impl, headers } = stubFetch([
      { status: 302, location: 'http://m.weibo.cn/api/x', setCookies: ['WEIBOCN_FROM=1234; Domain=weibo.cn; Path=/; Max-Age=3600'] },
      { status: 200 },
    ]);
    const session = new SiteSession({ enabled: true });
    await safeFetch('http://m.weibo.cn/', { method: 'GET' }, { viaProxy: false, fetchImpl: impl, session });
    expect(headers[0]?.['Cookie']).toBeUndefined();       // 首跳无前序状态
    expect(headers[1]?.['Cookie']).toBe('WEIBOCN_FROM=1234');
  });

  it('跨域重定向不把旧域 cookie 带过去（这是逐跳重算的意义）', async () => {
    const { impl, headers } = stubFetch([
      { status: 302, location: 'http://other.test/page', setCookies: ['secret-token=abc; Domain=weibo.cn; Path=/'] },
      { status: 200 },
    ]);
    const session = new SiteSession({ enabled: true });
    await safeFetch('http://m.weibo.cn/', { method: 'GET' }, { viaProxy: false, fetchImpl: impl, session });
    expect(headers[1]?.['Cookie']).toBeUndefined();
  });

  it('Referer 指向上一跳落地页，且同页重取不自我 refer', async () => {
    const { impl, headers } = stubFetch([
      { status: 200, url: 'http://x.test/a' },
      { status: 200, url: 'http://x.test/b' },
      { status: 200, url: 'http://x.test/b' },
    ]);
    const session = new SiteSession({ enabled: true });
    await safeFetch('http://x.test/a', { method: 'GET' }, { viaProxy: false, fetchImpl: impl, session });
    await safeFetch('http://x.test/b', { method: 'GET' }, { viaProxy: false, fetchImpl: impl, session });
    await safeFetch('http://x.test/b', { method: 'GET' }, { viaProxy: false, fetchImpl: impl, session });
    expect(headers[0]?.Referer).toBeUndefined();
    expect(headers[1]?.Referer).toBe('http://x.test/a');
    expect(headers[2]?.Referer).toBeUndefined();  // 与上一跳同页：不 refer 自己
  });

  it('enabled=false 时一个会话头都不加（退回冷请求）', async () => {
    const { impl, headers } = stubFetch([
      { status: 302, location: 'http://m.weibo.cn/api/x', setCookies: ['A=1; Path=/'] },
      { status: 200 },
    ]);
    const session = new SiteSession({ enabled: false });
    await safeFetch('http://m.weibo.cn/', { method: 'GET' }, { viaProxy: false, fetchImpl: impl, session });
    expect(headers[1]?.['Cookie']).toBeUndefined();
    expect(headers[1]?.Referer).toBeUndefined();
  });

  it('模型自传的 Cookie 会被站点下发的会话态覆盖（后者才是这个站刚给的）', async () => {
    const { impl, headers } = stubFetch([
      { status: 200, setCookies: ['site-issued=1; Path=/'] },
      { status: 200 },
    ]);
    const session = new SiteSession({ enabled: true });
    await safeFetch('http://x.test/a', { method: 'GET' }, { viaProxy: false, fetchImpl: impl, session });   // 先让 jar 有货
    await safeFetch('http://x.test/b', { method: 'GET', headers: { Cookie: 'model-guess=9' } }, { viaProxy: false, fetchImpl: impl, session });
    expect(headers[1]?.['Cookie']).toBe('site-issued=1');
  });
});
