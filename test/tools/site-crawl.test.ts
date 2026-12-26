import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { normalizeUrl, SiteCrawlTool } from '../../src/implementations/tools/web/site-crawl-tool.js';
import { FetchTool } from '../../src/implementations/tools/web/fetch-tool.js';
import { ResponseCache } from '../../src/implementations/cache/response-cache.js';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';

const ctx = { sessionId: 'test' };
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** 记录每个路径被请求的次数——去重与"禁入不发请求"都靠它断言。 */
const hits = new Map<string, number>();
let server: http.Server;
let origin: string;

const page = (title: string, links: string[]): string =>
  `<!doctype html><html><head><title>${title}</title></head><body>`
  + `<h1>${title}</h1><p>${title} 的正文内容，用于验证提取。</p>`
  + links.map((h) => `<a href="${h}">${h}</a>`).join('')
  + '</body></html>';

// 单行连续正文：详情页常把整段正文挤成一行（无换行），
// 用来验证 match 不会因“整页一行”而误报无命中或整行倾泄。
const onelineBody = (needle: string): string =>
  `<p>${'前置内容。'.repeat(80)}${needle}${'后续内容。'.repeat(80)}</p>`;
const oneline = (title: string, needle: string): string =>
  `<!doctype html><html><head><title>${title}</title></head><body>${onelineBody(needle)}</body></html>`;

const ROUTES: Record<string, string> = {
  '/': page('ROOT', ['/a', '/a#top', '/b?utm_source=google', '/b', '/admin/secret']),
  '/a': page('PAGE-A', ['/deep', '/']),
  '/b': page('PAGE-B', []),
  '/deep': page('PAGE-DEEP', ['/a']),
  '/admin/secret': page('ADMIN', []),
  '/wide': page('WIDE', ['/w1', '/w2', '/w3', '/w4', '/w5']),
  '/capped': page('CAPPED', ['/d1', '/d2', '/d3', '/d4', '/d5', '/d6']),
  '/moved/index.html': page('MOVED', ['sub']), // 相对链：基准正确时解析到 /moved/sub
  '/list_1': page('LIST-1', []),
  '/list_2': page('LIST-2', []),
  '/list_3': page('LIST-3', []),
  '/oneline': oneline('ONELINE', 'NEEDLE-XYZ'),
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    hits.set(path, (hits.get(path) ?? 0) + 1);
    if (path === '/robots.txt') {
      res.setHeader('content-type', 'text/plain');
      res.end('User-agent: *\nDisallow: /admin\n');
      return;
    }
    // 重定向测试源：301 到 /moved/index.html（验证相对链接按终点解析）。
    // 每跳固定 200ms：六跳必然超过给定的时限，"截止先到"因此可判定而不是碰运气。
    if (/^\/d\d$/.test(path)) {
      setTimeout(() => { res.setHeader('content-type', 'text/html'); res.end(page(path.slice(1).toUpperCase(), [])); }, 200);
      return;
    }
    if (path === '/old') {
      res.statusCode = 301;
      res.setHeader('location', `${origin}/moved/index.html`);
      res.end('');
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(ROUTES[path] ?? page('404', []));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

// 第二个源：Crawl-delay 巨大，专测"站点要求的间隔超过剩余预算→先收轮"（不真睡）。
let slowServer: http.Server;
let slowOrigin: string;
const slowHits: string[] = [];

beforeAll(async () => {
  slowServer = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    slowHits.push(path);
    res.setHeader('content-type', path === '/robots.txt' ? 'text/plain' : 'text/html');
    if (path === '/robots.txt') {
      res.end('User-agent: *\nCrawl-delay: 60\n');
      return;
    }
    res.end(page('SLOW-ROOT', ['/one', '/two']));
  });
  await new Promise<void>((r) => slowServer.listen(0, '127.0.0.1', r));
  slowOrigin = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => slowServer.close(() => r()));
});

function tool(cache?: ResponseCache): SiteCrawlTool {
  return new SiteCrawlTool({ viaProxy: false, session: new SiteSession({ enabled: true }), allowPrivate: true, robotsDefault: 'respect', timeoutMs: 30_000, ...(cache !== undefined ? { cache } : {}) });
}

describe('normalizeUrl（纯函数）', () => {
  it('剥 fragment、去跟踪参数、大小写归一', () => {
    expect(normalizeUrl('http://Ex.COM/p/#sec')).toBe('http://ex.com/p/'); // 尾斜杠保留：/p 与 /p/ 可能是不同资源
    expect(normalizeUrl('http://ex.com/p?utm_source=x&k=1')).toBe('http://ex.com/p?k=1');
    expect(normalizeUrl('http://ex.com/p?spm=a&k=1')).toBe('http://ex.com/p?k=1');
    expect(normalizeUrl('ftp://ex.com/p')).toBeNull();
    expect(normalizeUrl('not a url')).toBeNull();
  });
});

describe('分页 URL 模板（脚本生成、链接不在 DOM 里的列表）', () => {
  it('按推算页码一次批量取回全部页，且起始页不作链接跟进', async () => {
    hits.clear();
    const result = await tool().execute({
      url: `${origin}/list_1`,
      url_template: `${origin}/list_{page}`,
      page_range: { from: 1, to: 3 },
      limit: 5, delay_ms: 0, match: 'LIST',
    }, ctx);
    expect(result.ok).toBe(true);
    for (const p of [1, 2, 3]) {expect(hits.get(`/list_${p}`)).toBe(1);}
    if (result.ok) {
      expect(result.data).toContain('实抓 3 页');
      expect(result.data).toContain('LIST-3');
    }
    // 模板页不跟进链接：起始页若被当成普通页，会额外抓到 /a /b 等。
    expect(hits.has('/a')).toBe(false);
  });

  it('模板/区间不配对、缺占位符、反区间都在请求前拒绝', async () => {
    hits.clear();
    const cases = [
      { url: `${origin}/list_1`, url_template: `${origin}/list_{page}` },
      { url: `${origin}/list_1`, page_range: { from: 1, to: 3 } },
      { url: `${origin}/list_1`, url_template: `${origin}/list_1`, page_range: { from: 1, to: 3 } },
      { url: `${origin}/list_1`, url_template: `${origin}/list_{page}`, page_range: { from: 3, to: 1 } },
    ];
    for (const args of cases) {
      const r = await tool().execute(args, ctx);
      expect(r.ok).toBe(false);
      if (!r.ok) {expect(r.error).toContain('Invalid arguments');}
    }
    expect(hits.size).toBe(0);
  });
});

describe('SiteCrawlTool 参数校验（在任何请求之前）', () => {
  it('非法正则回喂 ok:false 并点名是哪一条，且零请求（抛穿会被循环记成 bug）', async () => {
    hits.clear();
    const bad = await tool().execute({ url: `${origin}/`, select_paths: ['('], delay_ms: 0 }, ctx);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {expect(bad.error).toContain('select_paths');}
    const bad2 = await tool().execute({ url: `${origin}/`, exclude_paths: ['[a-'], delay_ms: 0 }, ctx);
    expect(bad2.ok).toBe(false);
    if (!bad2.ok) {expect(bad2.error).toContain('exclude_paths');}
    expect(hits.size).toBe(0);
  });

  it('合法正则照常生效（校验没有把功能一起关掉）', async () => {
    hits.clear();
    const ok = await tool().execute({ url: `${origin}/`, select_paths: ['^/a$'], same_origin: true, delay_ms: 0 }, ctx);
    expect(ok.ok).toBe(true);
    if (ok.ok) {expect(ok.data).toContain('ROOT');}
  });
});

describe('SiteCrawlTool（本地爬取循环）', () => {
  it('depth=1：抓 root+直链，二跳页不抓；同一页多种写法只请求一次；robots 禁入零请求', async () => {
    hits.clear();
    const result = await tool().execute({ url: `${origin}/`, max_depth: 1, delay_ms: 0 }, ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) {return;}
    expect(result.data).toContain('ROOT');
    expect(result.data).toContain('PAGE-A');
    expect(result.data).toContain('PAGE-B');
    expect(result.data).not.toContain('PAGE-DEEP');
    expect(result.data).not.toContain('ADMIN');

    // 去重证据：/a 被 root 用三种写法引用 + /deep 回链，但请求恰 1 次
    expect(hits.get('/a')).toBe(1);
    // /b 与 /b?utm_* 归一为同一页
    expect(hits.get('/b')).toBe(1);
    // 禁入路径一次都不发
    expect(hits.get('/admin/secret')).toBeUndefined();
  });

  it('depth=2 时二跳页入列，且 visited 防回环（/ 再被 /a 引用不重抓）', async () => {
    hits.clear();
    const result = await tool().execute({ url: `${origin}/`, max_depth: 2, delay_ms: 0 }, ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) {return;}
    expect(result.data).toContain('PAGE-DEEP');
    expect(hits.get('/')).toBe(1); // root 不被 /a 的回链重抓
    expect(hits.get('/deep')).toBe(1);
  });

  it('limit 硬上限：limit=2 只抓两页', async () => {
    const result = await tool().execute({ url: `${origin}/`, max_depth: 2, limit: 2, delay_ms: 0 }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data.match(/===== \[/g) ?? []).toHaveLength(2);}
  });

  it('select_paths 过滤子链接', async () => {
    const result = await tool().execute({
      url: `${origin}/`, max_depth: 1, select_paths: ['/b'], delay_ms: 0,
    }, ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) {return;}
    expect(result.data).toContain('PAGE-B');
    expect(result.data).not.toContain('PAGE-A');
  });

  it('起始页本身被 robots 禁入 → 整轮拒绝且零页面请求', async () => {
    hits.clear();
    const result = await tool().execute({ url: `${origin}/admin/secret`, delay_ms: 0 }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('robots');}
    expect(hits.get('/admin/secret')).toBeUndefined();
  });

  it('max_breadth 限本页跟进数（A5 回归）：5 链只跟 2', async () => {
    const result = await tool().execute({ url: `${origin}/wide`, max_depth: 1, max_breadth: 2, delay_ms: 0 }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // /wide + 前两个链接页；后三个未被展开。
      expect(result.data.match(/===== \[/g) ?? []).toHaveLength(3);
      expect(result.data).toContain(`${origin}/w1`);
      expect(result.data).toContain(`${origin}/w2`);
      expect(result.data).not.toContain('/w3)');
    }
  });

  it('重定向后相对链接按终点解析（A3 回归）：/old→/moved/index.html，链 sub 解析到 /moved/sub', async () => {
    hits.clear();
    const result = await tool().execute({ url: `${origin}/old`, max_depth: 1, delay_ms: 0 }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('MOVED'); // 页记录的是落点 URL
      expect(hits.get('/moved/sub')).toBe(1); // 正确：按 /moved/ 解析
      expect(hits.get('/sub')).toBeUndefined(); // 错误基准（/old）会请求这里
    }
  });

  it('运行级截止早于内部预算：自行收轮，已抓页面照实交回', async () => {
    hits.clear();
    const capped = new SiteCrawlTool({ viaProxy: false, session: new SiteSession({ enabled: true }), allowPrivate: true, robotsDefault: 'respect', timeoutMs: 30_000 });
    const r = await capped.execute({ url: `${origin}/capped`, max_depth: 1, limit: 20, delay_ms: 0 },
      { sessionId: 'test', deadlineAtMs: Date.now() + 900 });
    // 关键不是抓了几页，而是没有空手而归：工具在编排层放弃它之前把结果交了回来。
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('CAPPED');
      expect(r.data).toContain('受本轮时限截停');
      expect(r.data).toContain('队列剩余');
      expect(r.data).not.toContain('已达页数上限');
    }
  }, 30_000);

  it('match 只回命中行并报命中页：跨页统计不必回显整页正文', async () => {
    hits.clear();
    const r = await tool().execute({ url: `${origin}/`, max_depth: 1, delay_ms: 0, match: 'PAGE-A' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      // root 与 /b 的正文里没有 PAGE-A：它们必须显示"无命中行"而不是被静默跳过——
      // 覆盖率本身就是统计题要的东西。
      expect(r.data).toContain('实抓 3 页');
      expect(r.data).toContain('命中页 1/3');
      expect(r.data).toContain('PAGE-A 的正文内容');
      expect(r.data).toContain('（本页无命中行）');
      expect(r.data).not.toContain('用于验证提取。/a');  // 未命中页没有整页倒出来
    }
  }, 30_000);

  it('单行连续正文：match 命中点前后留窗口，不误报无命中也不整行倾泄', async () => {
    hits.clear();
    const r = await tool().execute({ url: `${origin}/oneline`, delay_ms: 0, match: 'NEEDLE-XYZ' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('NEEDLE-XYZ');      // 命中
      expect(r.data).not.toContain('（本页无命中行）'); // 不得因整页一行而误报
      expect(r.data).toContain('…');               // 带截断标记的窗口片段
      // 整页正文约 800 字，但窗口应远短于此——未整行倾泄。
      expect(r.data.length).toBeLessThan(800);
    }
  }, 30_000);

  it('match 非法正则回喂 ok:false 并点名参数（抛穿会被循环记成 bug）', async () => {
    const bad = await tool().execute({ url: `${origin}/`, match: '[a-', delay_ms: 0 }, ctx);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {expect(bad.error).toContain('match');}
  });

  it('页数一多就压低每页显示：limit × max_chars 不再等于注入量', async () => {
    const capped = new SiteCrawlTool({ viaProxy: false, session: new SiteSession({ enabled: true }),
      allowPrivate: true, robotsDefault: 'respect', timeoutMs: 30_000, maxInjectChars: 1_200,
    });
    const r = await capped.execute({ url: `${origin}/`, max_depth: 1, delay_ms: 0, max_chars: 20_000 }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('实抓 3 页');
      expect(r.data).toContain('每页显示已压到 400 字');  // floor(1200 / 3)
      expect(r.data).toContain('受单次注入总量 1200 约束');
      expect(r.data).not.toContain('本页已截断，超出 19');  // 不是按 20000 截的
    }
  }, 30_000);

  it('坏参数：非 http 起始被拒', async () => {
    expect((await tool().execute({ url: 'file:///etc/passwd' }, ctx)).ok).toBe(false);
  });

  it('站点要求的间隔长于剩余预算：先收轮并如实说明，既不睡穿硬顶也不无间隔抢抓', async () => {
    slowHits.length = 0;
    const slowTool = new SiteCrawlTool({ viaProxy: false, session: new SiteSession({ enabled: true }), allowPrivate: true, robotsDefault: 'respect', timeoutMs: 2_000 });
    const result = await slowTool.execute({ url: `${slowOrigin}/`, max_depth: 1, delay_ms: 0 }, ctx);
    expect(result.ok).toBe(true); // 已抓到的首页仍正常交付，收轮不是失败
    if (result.ok) {
      expect(result.data).toContain('SLOW-ROOT');
      expect(result.data).toContain('先收轮');
      expect(result.data).toContain('队列剩余 2');
      expect(result.data).not.toContain('已达页数上限'); // 页数上限的误导文案不得出现
    }
    expect(slowHits.filter((p) => p === '/one' || p === '/two')).toHaveLength(0);
  }, 30_000);

  it('逐页写入本地缓存，且键与 web-fetch 无头请求完全互操作（折叠后单页零网络重取）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myharness-crawlcache-'));
    tempDirs.push(dir);
    const cache = new ResponseCache({ enabled: true, ttlMs: 60_000, maxEntries: 50, maxBytes: 10_000_000, dir });
    await tool(cache).execute({ url: `${origin}/b`, delay_ms: 0 }, ctx);

    const key = ResponseCache.key('web-fetch', [`${origin}/b`, '']);
    const entry = await cache.entry(key);
    expect(entry?.body).toContain('PAGE-B');

    // 关键断言：web-fetch 用同一缓存重取时命中，fetchImpl 一旦被调即爆——证明键互操作。
    const fetcher = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, cache,
      fetchImpl: (async () => {throw new Error('不该发网络请求');}) as unknown as typeof fetch,
    });
    const refetch = await fetcher.execute({ url: `${origin}/b` }, ctx);
    expect(refetch.ok).toBe(true);
    if (refetch.ok) {
      expect(refetch.data).toContain('本地缓存命中');
      expect(refetch.data).toContain('PAGE-B');
    }
  });
});
