import { describe, expect, it } from 'vitest';
import { FetchPolicyError, safeFetch } from '../src/implementations/tools/support/safe-fetch.js';

/** 依序吐出预置响应的假 fetch；记录实际请求过的 URL。 */
function stubFetch(steps: Array<{ status: number; location?: string }>) {
  const seen: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    const step = steps.shift();
    if (step === undefined) {throw new Error('stub fetch 步骤耗尽');}
    return new Response('', {
      status: step.status,
      headers: step.location !== undefined ? { location: step.location } : {},
    });
  }) as typeof fetch;
  return { impl, seen };
}

describe('safeFetch（SSRF 逐跳校验）', () => {
  it('普通 200 直接透传', async () => {
    const { impl, seen } = stubFetch([{ status: 200 }]);
    const res = await safeFetch('http://8.8.8.8/page', { method: 'GET' }, impl);
    expect(res.status).toBe(200);
    expect(seen).toEqual(['http://8.8.8.8/page']);
  });

  it('跟随到公网地址的重定向', async () => {
    const { impl, seen } = stubFetch([{ status: 302, location: 'http://8.8.8.8/final' }, { status: 200 }]);
    const res = await safeFetch('http://8.8.8.8/start', { method: 'GET' }, impl);
    expect(res.status).toBe(200);
    expect(seen).toEqual(['http://8.8.8.8/start', 'http://8.8.8.8/final']);
  });

  it('重定向指向内网 → 拒绝，且该跳根本不发请求', async () => {
    const { impl, seen } = stubFetch([{ status: 302, location: 'http://127.0.0.1/secret' }]);
    await expect(safeFetch('http://8.8.8.8/start', { method: 'GET' }, impl))
      .rejects.toThrow(FetchPolicyError);
    expect(seen).toEqual(['http://8.8.8.8/start']);
  });

  it('重定向链超过上限 → 拒绝', async () => {
    const steps = Array.from({ length: 10 }, () => ({ status: 302, location: 'http://8.8.8.8/loop' }));
    const { impl } = stubFetch(steps);
    await expect(safeFetch('http://8.8.8.8/start', { method: 'GET' }, impl, 3))
      .rejects.toThrow('redirect chain exceeds 3 hops');
  });

  it('拒绝非 http(s) 协议', async () => {
    const { impl } = stubFetch([{ status: 200 }]);
    await expect(safeFetch('file:///etc/passwd', { method: 'GET' }, impl))
      .rejects.toThrow('unsupported protocol');
  });

  it('相对/坏 URL → 拒绝', async () => {
    const { impl } = stubFetch([{ status: 200 }]);
    await expect(safeFetch('not-a-url', { method: 'GET' }, impl))
      .rejects.toThrow('absolute URL');
  });
});
