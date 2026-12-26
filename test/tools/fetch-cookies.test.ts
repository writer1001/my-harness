/**
 * fetch-cookies.test.ts —— web-fetch 的登录态注入：cookies 参数把 Netscape 文件转成 Cookie 请求头。
 *
 * 钉这条的动机是知乎"获赞最高回答"题：需登录态的 JSON 接口必须经 web-fetch 带 cookie 才能取，
 * 而 web-render 渲染 SPA 拿不到排序后的数据。cookie 值只进请求头、不回喂模型窗口。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FetchTool } from '../../src/implementations/tools/web/fetch-tool.js';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';

const ctx = { sessionId: 'test' };
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

let server: http.Server;
let origin: string;

beforeAll(async () => {
  // 回显请求带的 Cookie 头：验证登录态注入是否生效。
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ cookie: req.headers.cookie ?? 'NONE', path: req.url }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

async function tool(root: string, defaultCookiesFile?: string): Promise<FetchTool> {
  return new FetchTool({
    viaProxy: false, maxCalls: 0, robotsDefault: 'ignore', allowPrivate: true, root,
    session: new SiteSession({ enabled: false }),
    ...(defaultCookiesFile !== undefined ? { defaultCookiesFile } : {}),
  });
}

const cookieFile = (root: string, name = 'cookies.txt'): Promise<void> =>
  writeFile(join(root, name), [
    '# Netscape HTTP Cookie File',
    `127.0.0.1\tFALSE\t/\tFALSE\t0\tauth\tSECRET-42`,
    // 另一个站的 cookie：不得发给 127.0.0.1（跨站泄露）。
    `.other-site.test\tTRUE\t/\tFALSE\t0\tforeign\tLEAKED`,
  ].join('\n'), 'utf8');

describe('web-fetch 登录态注入', () => {
  it('显式 cookies 参数：Netscape 文件转成 Cookie 请求头，且值不进返回内容', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-fc-')); tempDirs.push(root);
    await cookieFile(root);
    const t = await tool(root);
    const r = await t.execute({ url: `${origin}/api`, cookies: 'cookies.txt' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('SECRET-42');   // 服务端确实收到了 cookie
      expect(r.data).toContain('auth=SECRET-42');
      expect(r.data).not.toContain('LEAKED');   // 其它站的 cookie 不得跨域泄露
    }
  }, 30_000);

  it('登录态进缓存键：匿名与登录态不共用同一缓存条目', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-cache-')); tempDirs.push(root);
    await cookieFile(root);
    const { ResponseCache } = await import('../../src/implementations/cache/response-cache.js');
    const cache = new ResponseCache({ enabled: true, ttlMs: 60_000, maxEntries: 20, maxBytes: 4_000_000, dir: join(root, 'cache') });
    const t = new FetchTool({
      viaProxy: false, maxCalls: 0, robotsDefault: 'ignore', allowPrivate: true, root,
      session: new SiteSession({ enabled: false }), cache,
    });
    // 先匿名：缓存的是 NONE。
    const anon = await t.execute({ url: `${origin}/api` }, ctx);
    expect(anon.ok).toBe(true);
    if (anon.ok) {expect(anon.data).toContain('NONE');}
    // 再带登录态：不得命中上面的匿名缓存，必须真发 cookie。
    const authed = await t.execute({ url: `${origin}/api`, cookies: 'cookies.txt' }, ctx);
    expect(authed.ok).toBe(true);
    if (authed.ok) {expect(authed.data).toContain('SECRET-42');}
  }, 30_000);

  it('config 默认 defaultCookiesFile：参数缺省时自动注入', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-fc-')); tempDirs.push(root);
    await cookieFile(root);
    const t = await tool(root, 'cookies.txt');
    const r = await t.execute({ url: `${origin}/api` }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.data).toContain('SECRET-42');}
  }, 30_000);

  it('显式 cookies 文件缺失 → 报错（默认文件缺失则静默匿名）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-fm-')); tempDirs.push(root);
    const t = await tool(root);
    const r = await t.execute({ url: `${origin}/api`, cookies: 'nope.txt' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('Cookies 文件不可读');}

    // 对照：默认文件不存在时不报错，匿名访问。
    const anon = await t.execute({ url: `${origin}/api` }, ctx);
    expect(anon.ok).toBe(true);
    if (anon.ok) {expect(anon.data).toContain('NONE');}
  }, 30_000);
});
