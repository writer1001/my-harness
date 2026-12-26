/**
 * response-body.test.ts —— 响应体不许晾着的纪律
 *
 * 为什么要钉住：undici 交出的响应体是一条被 stream 占住的连接。既不读也不 cancel，
 * 这条连接就不回连接池。单次抓取看不出问题，site-crawl 一轮几十页、bulk-fetch 上百个 URL
 * 就会攒成"越跑越慢、最后全在等连接"。这类失效不报错、不崩，只能靠断言"被读光或被 cancel"。
 *
 * 释放有两种合法形态——读光或 cancel——探针因此数两件事。两个实测结论决定了写法：
 * reader.cancel() 之后 stream.locked 仍是 true；已 close 的流再 cancel 不回调 on_cancel。
 * 拿 locked 或"任何流都能观测 cancel"当判据，会写出永远为假的断言。
 * 所以预期被 cancel 的用例给一条还没结束的流（ended: false），预期被读光的用例给结束的流。
 *
 * 另一个坑是本文件自己踩过的：手工仿的 body 少仿一个方法，调用方拿到 undefined 又被
 * catch 静默吞掉，测试就"通过"了。现在替身自带方法自检。
 */
import { describe, expect, it } from 'vitest';
import { FetchTool } from '../../src/implementations/tools/web/fetch-tool.js';
import { SiteCrawlTool } from '../../src/implementations/tools/web/site-crawl-tool.js';
import { FileDownloadTool } from '../../src/implementations/tools/download/file-download-tool.js';
import { discardBody, readCappedText } from '../../src/implementations/tools/support/safe-body.js';
import { safeFetch } from '../../src/implementations/tools/support/safe-fetch.js';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';

const ctx = { sessionId: 'test' };

interface FakeInit {
  readonly status: number;
  readonly contentType: string;
  readonly location?: string;
  readonly declared?: number;
  readonly chunks?: readonly string[];
  /** 服务端是否已发完。断言"被 cancel"的用例必须传 false，见文件头。默认 true。 */
  readonly ended?: boolean;
}

/** 一条响应，加"有没有被处理掉"的探针。 */
function fakeResponse(init: FakeInit): { response: Response; released: () => boolean } {
  let cancelled = 0;
  let drained = 0;
  const inner = new ReadableStream({
    start(controller) {
      for (const chunk of init.chunks ?? ['服务端返回的一段说明文字']) {controller.enqueue(new TextEncoder().encode(chunk));}
      if (init.ended ?? true) {controller.close();}
    },
    cancel() {cancelled += 1;},
  });
  const body = {
    cancel: (): Promise<void> => inner.cancel(),
    getReader: () => {
      const reader = inner.getReader();
      const origin = reader.read.bind(reader);
      reader.read = async () => {
        const result = await origin();
        if (result.done) {drained += 1;}
        return result;
      };
      return reader;
    },
  };
  expect(typeof body.cancel).toBe('function');
  expect(typeof body.getReader).toBe('function');

  const headers = new Headers({ 'content-type': init.contentType });
  if (init.declared !== undefined) {headers.append('content-length', String(init.declared));}
  if (init.location !== undefined) {headers.append('location', init.location);}
  const response = {
    ok: init.status >= 200 && init.status < 300,
    status: init.status, statusText: 'Status', url: 'https://files.example.test/x', headers, body,
  } as unknown as Response;
  return { response, released: () => cancelled > 0 || drained > 0 };
}

/**
 * 每次调用交出一个新响应。真实重试链上每跳都是独立连接，
 * 复用同一对象会让后一跳读到已经处理过的流，测不到东西。
 */
function queue(...responses: readonly Response[]): { fetch: typeof fetch; calls: () => number } {
  let at = 0;
  const fetchImpl = (async () => {
    const hit = responses[Math.min(at, responses.length - 1)];
    at += 1;
    return hit ?? ({} as Response);
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, calls: () => at };
}

describe('safeFetch 的重定向链', () => {
  it('每一跳都被处理掉（回归：跟跳的中间响应此前既不读也不 cancel）', async () => {
    const h1 = fakeResponse({ status: 302, contentType: 'text/html', location: 'https://files.example.test/2', ended: false });
    const h2 = fakeResponse({ status: 301, contentType: 'text/html', location: 'https://files.example.test/x', ended: false });
    const last = fakeResponse({ status: 200, contentType: 'text/html', chunks: ['终点正文'] });
    const spy = queue(h1.response, h2.response, last.response);
    const r = await safeFetch('https://files.example.test/1', { method: 'GET' },
      { viaProxy: false, fetchImpl: spy.fetch, allowPrivate: true });
    expect(r.status).toBe(200);
    expect(spy.calls()).toBe(3);
    expect(h1.released()).toBe(true);
    expect(h2.released()).toBe(true);
  });

  it('跳数超限抛出前也先释放最后一条', async () => {
    const hop = fakeResponse({ status: 302, contentType: 'text/html', location: 'https://files.example.test/again', ended: false });
    const spy = queue(hop.response, hop.response, hop.response);
    await expect(safeFetch('https://files.example.test/1', { method: 'GET' },
      { viaProxy: false, fetchImpl: spy.fetch, allowPrivate: true, maxRedirects: 2 })).rejects.toThrow('redirect chain');
    expect(hop.released()).toBe(true);
  });
});

describe('discardBody 与体积闸门', () => {
  it('discardBody 取消响应体；body 为 null 时静默不抛', async () => {
    const { response, released } = fakeResponse({ status: 200, contentType: 'text/plain', ended: false });
    await discardBody(response);
    expect(released()).toBe(true);
    await expect(discardBody({ body: null } as unknown as Response)).resolves.toBeUndefined();
  });

  it('声明体积超限的早退同样释放（回归：这条分支原本直接 return，把整份响应晾在外面）', async () => {
    const { response, released } = fakeResponse({ status: 200, contentType: 'text/plain', declared: 99_000_000, ended: false });
    const read = await readCappedText(response, 1_000);
    expect(read.ok).toBe(false);
    expect(released()).toBe(true);
  });

  it('逐块超限时同样释放', async () => {
    const { response, released } = fakeResponse({ status: 200, contentType: 'text/plain', chunks: ['a'.repeat(4_000)], ended: false });
    const read = await readCappedText(response, 500);
    expect(read.ok).toBe(false);
    expect(released()).toBe(true);
  });
});

describe('web-fetch 对失败响应的处置', () => {
  it('非 2xx 不读正文，但连接必须回到池里', async () => {
    const { response, released } = fakeResponse({ status: 403, contentType: 'text/html', ended: false });
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'ignore', allowPrivate: true, fetchImpl: queue(response).fetch });
    const r = await tool.execute({ url: 'https://files.example.test/x' }, ctx);
    expect(r.ok).toBe(false);
    expect(released()).toBe(true);
  });

  it('重试耗尽后带服务端说明并释放连接（只给状态码，模型看不出为什么被拒）', async () => {
    const first = fakeResponse({ status: 429, contentType: 'text/plain', ended: false });
    const last = fakeResponse({ status: 429, contentType: 'text/plain', chunks: ['请求过于频繁，请 30 秒后再试'] });
    const spy = queue(first.response, last.response);
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, maxRetries: 1, retryDelayMs: 1, fetchImpl: spy.fetch,
    });
    const r = await tool.execute({ url: 'https://files.example.test/x', retry_on: [429] }, ctx);
    expect(spy.calls()).toBe(2);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('请求过于频繁');}
    expect(first.released()).toBe(true);
    expect(last.released()).toBe(true);
  });

  it('取消不得被伪装成一次成功抓取（回归：旧顺序先回落到陈旧副本，交出旧内容还算成功）', async () => {
    const ac = new AbortController();
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true,
      fetchImpl: (async () => {ac.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' });}) as unknown as typeof fetch,
    });
    const r = await tool.execute({ url: 'https://files.example.test/x' }, { sessionId: 't', signal: ac.signal });
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('取消');}
  });

  it('默认对 503 重试一次；过长 Retry-After 不提前重试', async () => {
    const first = fakeResponse({ status: 503, contentType: 'text/plain', ended: false });
    const second = fakeResponse({ status: 200, contentType: 'text/plain', chunks: ['正常正文'] });
    const spy = queue(first.response, second.response);
    const result = await new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'ignore', allowPrivate: true, retryDelayMs: 1, fetchImpl: spy.fetch })
      .execute({ url: 'https://files.example.test/x' }, ctx);
    expect(result.ok).toBe(true);
    expect(spy.calls()).toBe(2);
    expect(first.released()).toBe(true);

    const limited = queue(new Response(null, { status: 429, headers: { 'retry-after': '90' } }));
    const rejected = await new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'ignore', allowPrivate: true, fetchImpl: limited.fetch })
      .execute({ url: 'https://files.example.test/x' }, ctx);
    expect(rejected.ok === false && rejected.error).toContain('未重试');
    expect(limited.calls()).toBe(1);
  });

  it('声明的单次调用截止覆盖实际最坏链（初请 + 预热 + 全部重试 + 三角退避 + robots + 礼貌等待）', () => {
    const tool = new FetchTool({ robotsDefault: 'respect', viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), timeoutMs: 30_000, maxRetries: 2, retryDelayMs: 1_000 });
    // 预热跳不占重试额度，且触发预热的初请本身也可能慢到接近一跳超时：实际最坏是
    // (retries+3) 跳请求，退避是三角和（1s+2s）。前一版把预热计入却仍漏了初请那一跳。
    expect(tool.timeoutMs).toBeGreaterThanOrEqual(30_000 * 5 + 3_000);
    expect(tool.timeoutMs).toBeLessThan(30_000 * 5 + 3_000 + 90_000); // 余量有界：robots+等待顶+杂项
  });
});

describe('site-crawl 的逐页处置', () => {
  it('起始页非 2xx 不留悬挂连接，且整轮不算失败', async () => {
    const denied = fakeResponse({ status: 404, contentType: 'text/html', ended: false });
    const tool = new SiteCrawlTool({ viaProxy: false, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, timeoutMs: 5_000, fetchImpl: queue(denied.response).fetch,
    });
    const r = await tool.execute({ url: 'https://files.example.test/', max_depth: 1, limit: 2, delay_ms: 0 }, ctx);
    expect(r.ok).toBe(true);
    expect(denied.released()).toBe(true);
  });

  it('子页类型不合（跳页这一支最常走）同样释放', async () => {
    const root = fakeResponse({ status: 200, contentType: 'text/html', chunks: ['<html><body><a href="/api">api 端点说明</a></body></html>'] });
    const json = fakeResponse({ status: 200, contentType: 'application/json', ended: false });
    const spy = queue(root.response, json.response);
    const tool = new SiteCrawlTool({ viaProxy: false, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, timeoutMs: 5_000, fetchImpl: spy.fetch,
    });
    const r = await tool.execute({ url: 'https://files.example.test/', max_depth: 1, limit: 2, delay_ms: 0 }, ctx);
    expect(r.ok).toBe(true);
    expect(spy.calls()).toBe(2);   // 确实爬到了子页，否则这条断言是空的
    expect(json.released()).toBe(true);
  });
});

describe('file-download 的拒收路径', () => {
  it('返回 HTML 时不写盘也不留连接', async () => {
    const { response, released } = fakeResponse({ status: 200, contentType: 'text/html', ended: false });
    const tool = new FileDownloadTool({ viaProxy: false, root: '/tmp/myharness-dl-none', robotsDefault: 'ignore', fetchImpl: queue(response).fetch });
    const r = await tool.execute({ url: 'https://files.example.test/page.html' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('HTML');}
    expect(released()).toBe(true);
  });

  it('声明体积超限就在传输前拒绝：不白收一遍流，也不留半份文件', async () => {
    let pulled = 0;
    const body = new ReadableStream({
      start(controller) {controller.enqueue(new Uint8Array(1024));},
      pull() {pulled += 1;},
    });
    const headers = new Headers({ 'content-type': 'application/octet-stream', 'content-length': String(400 * 1024 * 1024) });
    const response = { ok: true, status: 200, statusText: 'OK', url: 'https://files.example.test/big.bin', headers, body } as unknown as Response;
    const tool = new FileDownloadTool({ viaProxy: false, root: '/tmp/myharness-dl-none', robotsDefault: 'ignore', fetchImpl: queue(response).fetch });
    const r = await tool.execute({ url: 'https://files.example.test/big.bin', max_mb: 200 }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('未开始下载');}
    expect(pulled).toBe(0);
    await expect(body.cancel()).resolves.toBeUndefined();   // 收尾不留未结束的流，避免测试挂住
  });
});
