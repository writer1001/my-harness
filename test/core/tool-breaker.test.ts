/**
 * tool-breaker.test.ts —— 三道熔断状态机的纯函数化契约
 *
 * 熔断的判定来自事件序列与调用方传入的时间，不读墙上时钟；同一序列在任何时刻重放
 * 都得到同一拦截结论。三道防线各管一种干耗，互不替代。
 */
import { describe, expect, it } from 'vitest';
import { ToolBreaker } from '../../src/core/agent-loop/breaker.js';
import type { ToolCall } from '../../src/types/index.js';

const T0 = 1_700_000_000_000;

function call(name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id: `c_${name}`, name, arguments: args };
}

function ok(data: string): { ok: true; data: string } {
  return { ok: true, data };
}

function fail(error: string, host?: string): { ok: false; error: string; unreachable?: { host: string } } {
  return { ok: false, error, ...(host !== undefined ? { unreachable: { host } } : {}) };
}

describe('ToolBreaker', () => {
  it('精确重复：相同签名连续三次相同结果后短路，空闲超过 TTL 后重新计数', () => {
    const breaker = new ToolBreaker();
    const c = call('lookup', { q: 'a' });
    for (let i = 0; i < 3; i += 1) {
      expect(breaker.block(c, T0 + i * 1000)).toBeUndefined();
      breaker.record(c, ok('same'), T0 + i * 1000, T0 + i * 1000 + 100);
    }
    expect(breaker.block(c, T0 + 3_000)?.reason).toBe('重复调用');
    // 工具自身耗时长不应重置计数：空闲间隔用上次结果回来时刻到本次发起时刻衡量。
    const idleStart = T0 + 3_000 + 59_000;
    expect(breaker.block(c, idleStart)?.reason).toBe('重复调用');
    expect(breaker.block(c, idleStart + 2_000)).toBeUndefined();
  });

  it('同域墙：跨工具累计，成功才清账，非墙失败不清零', () => {
    const breaker = new ToolBreaker();
    const fetchCall = call('web-fetch', { url: 'https://example.org/a' });
    const renderCall = call('web-render', { url: 'https://example.org/b' });
    breaker.record(fetchCall, fail('HTTP 502'), T0, T0 + 100);
    breaker.record(renderCall, fail('page navigating'), T0 + 200, T0 + 300);
    breaker.record(fetchCall, fail('HTTP 403'), T0 + 400, T0 + 500);
    expect(breaker.block(renderCall, T0 + 600)?.reason).toBe('同一域名反复不可达');
    expect(breaker.block(renderCall, T0 + 600)?.note).toContain('example.org');

    // 其他域名互不影响。
    expect(breaker.block(call('web-fetch', { url: 'https://other.org/x' }), T0 + 600)).toBeUndefined();

    // 成功清账后才允许继续。
    breaker.record(fetchCall, ok('x'.repeat(300)), T0 + 700, T0 + 800);
    expect(breaker.block(fetchCall, T0 + 900)).toBeUndefined();
  });

  it('域名预算：只看同域 web-fetch/web-render 调用次数，不看结果好坏；site-crawl 不计数', () => {
    const breaker = new ToolBreaker();
    const c = call('web-fetch', { url: 'https://slow.example/x' });
    for (let i = 0; i < 8; i += 1) {
      const t = T0 + i * 1000;
      expect(breaker.block(c, t)).toBeUndefined();
      breaker.record(c, ok(`结果长度足够 ${i} `.repeat(30)), t, t + 100);
    }
    expect(breaker.block(c, T0 + 9_000)?.reason).toBe('同一域名调用超预算');
    expect(breaker.block(call('web-render', { url: 'https://slow.example/y' }), T0 + 9_000)?.reason)
      .toBe('同一域名调用超预算');
    expect(breaker.block(call('web-fetch', { url: 'https://fresh.example/x' }), T0 + 9_000)).toBeUndefined();

    // site-crawl 的调用本身不累加域名预算：即使它被该域已有的预算拦住，也不会把新域名推到上限。
    const other = new ToolBreaker();
    const crawl = call('site-crawl', { url: 'https://crawl.example/y' });
    for (let i = 0; i < 10; i += 1) {
      other.record(crawl, ok('x'.repeat(300)), T0 + i * 1000, T0 + i * 1000 + 100);
    }
    expect(other.block(call('web-fetch', { url: 'https://crawl.example/x' }), T0 + 11_000)).toBeUndefined();
  });

  it('工具自报 unreachable.host 优先于参数 host，确定的时间与事件序列给出确定判定', () => {
    const a = new ToolBreaker();
    const b = new ToolBreaker();
    const c = call('platform-extract', { url: 'https://arg.example/x' });
    for (const [i, breaker] of [a, b].entries()) {
      const t = T0 + i * 1_000;
      breaker.record(c, fail('HTTP 502', 'reported.example'), t, t + 50);
      breaker.record(c, fail('HTTP 502', 'reported.example'), t + 100, t + 150);
      breaker.record(c, fail('HTTP 502', 'reported.example'), t + 200, t + 250);
    }
    expect(a.block(call('web-fetch', { url: 'https://reported.example/z' }), T0 + 500)?.reason)
      .toBe('同一域名反复不可达');
    expect(a.block(call('web-fetch', { url: 'https://arg.example/z' }), T0 + 500)).toBeUndefined();
    expect(a.block(c, T0 + 500)?.reason).toBe(b.block(c, T0 + 500)?.reason);
  });
});
