/**
 * fetch-resilience.test.ts —— web-fetch 的限时弹性：连续失败熔断 + 二进制体指引
 *
 * 钉这两条的起因是真实跑分现场（12-16 批次）：世界遗产题对同一 403 页连抓 10 次，
 * 烧掉约 25 秒与 5 个轮次；骰子题把一张 PNG 的 8KB 乱码读进上下文后对着它猜了近 40 秒，
 * 最终两题都没能交卷。熔断把"重试无用"变成一次短路回执；二进制指引把乱码换成明确的
 * 下一步（OCR / file-download+document-read / 换文本来源）。
 *
 * 计数断言一律用 500 喂 mock：403/401/432 会触发访客预热（每主机一次），把网络调用数
 * 搅浑；500 不预热也不在默认重试之列，一发一个准。
 */
import { describe, expect, it } from 'vitest';
import { FetchTool, classifyBinaryBody } from '../../src/implementations/tools/web/fetch-tool.js';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';

const ctx = { sessionId: 'test' };

/** 固定状态的 mock：记录真实发出的网络请求次数。 */
function scripted(status: number, body = 'plain body text', contentType = 'text/plain'): { fetch: typeof fetch; calls: () => number } {
  let at = 0;
  const fetchImpl = (async () => {
    at += 1;
    return new Response(body, { status, headers: { 'content-type': contentType } });
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, calls: () => at };
}

function tool(spy: { fetch: typeof fetch }): FetchTool {
  return new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'ignore', allowPrivate: true, fetchImpl: spy.fetch });
}

describe('连续失败熔断', () => {
  it('同一 URL 连续失败 2 次后，第 3 次不再发网络请求，回执指引换路', async () => {
    const spy = scripted(500);
    const t = tool(spy);
    const url = 'https://example.test/blocked';
    expect((await t.execute({ url }, ctx)).ok).toBe(false);
    expect((await t.execute({ url }, ctx)).ok).toBe(false);
    expect(spy.calls()).toBe(2);
    const third = await t.execute({ url }, ctx);
    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.error).toContain('已连续失败 2 次');
      expect(third.error).toContain('换来源');
    }
    expect(spy.calls()).toBe(2); // 第 3 次没碰网络
  });

  it('成功一次即清账：间歇性失败不累积', async () => {
    // 序列 500,200,500,500：第一次记账、第二次成功清零、后两次重新记账，第五次被拦。
    const responses = [500, 200, 500, 500];
    let at = 0;
    const fetchImpl = (async () => {
      const status = responses[at] ?? 500;
      at += 1;
      return new Response(status === 200 ? 'ok body text here' : 'err', {
        status, headers: { 'content-type': 'text/plain' },
      });
    }) as unknown as typeof fetch;
    const t = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'ignore', allowPrivate: true, fetchImpl });
    const url = 'https://example.test/flaky';
    for (let i = 0; i < 4; i += 1) {await t.execute({ url }, ctx);}
    const fifth = await t.execute({ url }, ctx);
    expect(fifth.ok).toBe(false);
    if (!fifth.ok) {expect(fifth.error).toContain('已连续失败 2 次');}
    expect(at).toBe(4); // 第 5 次被拦，没发网络
  });

  it('不同 URL 互不影响', async () => {
    const spy = scripted(500);
    const t = tool(spy);
    await t.execute({ url: 'https://example.test/a' }, ctx);
    await t.execute({ url: 'https://example.test/a' }, ctx);
    const b = await t.execute({ url: 'https://example.test/b' }, ctx);
    expect(b.ok).toBe(false); // b 的第一次失败照常发网络
    expect(spy.calls()).toBe(3);
  });
});

describe('二进制体指引', () => {
  it('content-type 是图片：不读正文，回执给出 image-view 看图指引', async () => {
    const spy = scripted(200, 'not-really-read', 'image/png');
    const r = await tool(spy).execute({ url: 'https://example.test/shot.png' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('图片二进制');
      expect(r.error).toContain('image-view');
    }
  });

  it('content-type 是 PDF：指引 file-download + document-read', async () => {
    const spy = scripted(200, 'not-really-read', 'application/pdf');
    const r = await tool(spy).execute({ url: 'https://example.test/report.pdf' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('PDF');
      expect(r.error).toContain('document-read');
    }
  });

  it('content-type 谎称文本但正文是 %PDF：魔数兜底', async () => {
    const spy = scripted(200, '%PDF-1.4 fake pdf body', 'text/plain');
    const r = await tool(spy).execute({ url: 'https://example.test/liar' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('document-read');}
  });

  it('正常文本不受影响', async () => {
    const spy = scripted(200, 'hello world body', 'text/plain');
    const r = await tool(spy).execute({ url: 'https://example.test/text' }, ctx);
    expect(r.ok).toBe(true);
  });
});

describe('classifyBinaryBody 纯判定', () => {
  it('content-type 前缀即断定，不看正文', () => {
    expect(classifyBinaryBody('image/png', undefined)).toBe('image/png');
    expect(classifyBinaryBody('application/pdf; charset=x', undefined)).toBe('application/pdf');
    expect(classifyBinaryBody('text/plain', undefined)).toBeUndefined();
    expect(classifyBinaryBody('application/octet-stream', undefined)).toBeUndefined();
  });

  it('ASCII 稳定魔数：GIF8 / RIFF…WEBP / PK', () => {
    expect(classifyBinaryBody('text/plain', 'GIF89a....')).toBe('image/gif');
    expect(classifyBinaryBody('text/plain', 'RIFF....WEBPxxxx')).toBe('image/webp');
    expect(classifyBinaryBody('text/plain', 'PK\u0003\u0004....')).toBe('application/zip');
  });

  it('替换字符密度兜底：成片替换字符即疑二进制', () => {
    expect(classifyBinaryBody('text/html', '\uFFFD'.repeat(40) + 'abcdef')).toBeDefined();
    expect(classifyBinaryBody('text/html', '正常文本内容，没有乱码。'.repeat(10))).toBeUndefined();
  });
});
