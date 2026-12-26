import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FetchTool } from '../../src/implementations/tools/web/fetch-tool.js';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';

const ctx = { sessionId: 'test' };

let server: http.Server;
let origin: string;
const robotsHits: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    robotsHits.push(req.url ?? '?');
    res.setHeader('content-type', req.url === '/robots.txt' ? 'text/plain' : 'text/html');
    if (req.url === '/robots.txt') {
      // Crawl-delay 用 0.2s：验证节流不卡死测试，又能断言串行间隔存在。
      res.end('User-agent: *\nDisallow: /secret\nCrawl-delay: 0.2\n');
      return;
    }
    res.end('<html><body><p>OK-' + req.url + '</p></body></html>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

// 第二个源：Crawl-delay 远超 web-fetch 的等待上限，专测"等不起→拒绝"而不会真睡。
let slowServer: http.Server;
let slowOrigin: string;
const slowPageHits: string[] = [];

beforeAll(async () => {
  slowServer = http.createServer((req, res) => {
    res.setHeader('content-type', req.url === '/robots.txt' ? 'text/plain' : 'text/html');
    if (req.url === '/robots.txt') {
      res.end('User-agent: *\nCrawl-delay: 30\n');
      return;
    }
    slowPageHits.push(req.url ?? '?');
    res.end('<html><body><p>SLOW</p></body></html>');
  });
  await new Promise<void>((r) => slowServer.listen(0, '127.0.0.1', r));
  slowOrigin = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => slowServer.close(() => r()));
});

describe('FetchTool × robots.txt（本地服务器集成）', () => {
  it('respect：被 Disallow 的路径拒绝，未禁路径放行', async () => {
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'respect', allowPrivate: true });
    const denied = await tool.execute({ url: `${origin}/secret/data` }, ctx);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {expect(denied.error).toContain('robots.txt');}

    const allowed = await tool.execute({ url: `${origin}/page` }, ctx);
    expect(allowed.ok).toBe(true);
  }, 30_000);

  it('ignore：完全不探测 robots.txt', async () => {
    const before = robotsHits.filter((u) => u === '/robots.txt').length;
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'ignore', allowPrivate: true });
    const result = await tool.execute({ url: `${origin}/secret/data` }, ctx);
    expect(result.ok).toBe(true);
    const after = robotsHits.filter((u) => u === '/robots.txt').length;
    expect(after).toBe(before); // 一次 robots 请求都没发
  }, 30_000);

  it('respect + 不放行私址：内网目标被拒且**一个包都不发**（robots 探测不得当 SSRF 探针）', async () => {
    const before = robotsHits.length;
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'respect' }); // allowPrivate 默认 false
    const result = await tool.execute({ url: `${origin}/page` }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('private networks');}
    expect(robotsHits.length).toBe(before); // 含 robots.txt 在内零请求
  }, 30_000);

  it('同 origin 的 robots 只拉一次（跨实例无关；实例内缓存生效）', async () => {
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'respect', allowPrivate: true });
    const before = robotsHits.filter((u) => u === '/robots.txt').length;
    await tool.execute({ url: `${origin}/a` }, ctx);
    await tool.execute({ url: `${origin}/b` }, ctx);
    const after = robotsHits.filter((u) => u === '/robots.txt').length;
    expect(after - before).toBe(1); // 第二页直接吃缓存，严格 1 次
  }, 30_000);

  it('Crawl-delay 超过等待上限：如实拒绝而不睡穿，内容页零请求（自声明挂钟不说谎）', async () => {
    slowPageHits.length = 0;
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'respect', allowPrivate: true });
    const first = await tool.execute({ url: `${slowOrigin}/a` }, ctx);
    expect(first.ok).toBe(true);   // 首次没有历史命中，直接放行
    const second = await tool.execute({ url: `${slowOrigin}/b` }, ctx);
    expect(second.ok).toBe(false); // 站点要 30s，工具只肯等 20s：拒绝而非睡穿挂钟顶
    if (!second.ok) {expect(second.error).toContain('等待上限');}
    expect(slowPageHits).toEqual(['/a']); // 第二发根本没出本地网络栈
  }, 30_000);
});
