/**
 * fetch-window.test.ts —— web-fetch 的返回窗口三态：默认量、offset 翻页、find 定位
 *
 * 钉这条的起因是真实跑分现场：模型要在长页里找一句结论，就用同一 URL 换 offset 连抓六次，
 * 每次把整窗重发（一题因此多烧数万 token，最后仍没找到）。find 是那条路的替代品，
 * 所以"命中坐标准确、命中后不必再取、未命中如实说"必须成契约，而不是实现细节。
 *
 * 正文一律以 text/plain 喂入：绕开 HTML 正文提取，断言只落在窗口逻辑上，不掺解析差异。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FetchTool } from '../../src/implementations/tools/web/fetch-tool.js';
import { ResponseCache } from '../../src/implementations/cache/response-cache.js';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';

const ctx = { sessionId: 'test' };
const MARKER = 'GOAL VALUE 42';
const BODY = `${'x'.repeat(15000)}${MARKER}${'-'.repeat(400)}`;
const dirs: string[] = [];
const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-window-'));
  dirs.push(dir);
  return dir;
};
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** 每次调用都回同一份长正文，并记录真实发出过几次网络请求。 */
function scripted(): { fetch: typeof fetch; calls: () => number } {
  let at = 0;
  const fetchImpl = (async () => {
    at += 1;
    return new Response(BODY, { headers: { 'content-type': 'text/plain' } });
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, calls: () => at };
}

function tool(spy: { fetch: typeof fetch; calls: () => number }, cache?: ResponseCache): FetchTool {
  return new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
    robotsDefault: 'ignore', allowPrivate: true, fetchImpl: spy.fetch,
    ...(cache !== undefined ? { cache } : {}),
  });
}

describe('web-fetch 的窗口选择', () => {
  it('缺省只回 8000 字符，并如实标注还有多少没给', async () => {
    const r = await tool(scripted()).execute({ url: 'https://files.example.test/page' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.length).toBeLessThan(9_000);
      expect(r.data).toContain('已截断');
      expect(r.data).not.toContain(MARKER); // 目标句就在窗口外——这正是过去反复重取的现场
    }
  });

  it('find 一次命中即可：给出命中坐标与上下文，空白与大小写都宽容', async () => {
    const spy = scripted();
    const r = await tool(spy).execute({ url: 'https://files.example.test/page', find: 'goal   value 42' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain(`[命中第 1/1 处（第 ${BODY.indexOf(MARKER)} 字符，正文总长 ${BODY.length}）]`);
      expect(r.data).toContain(MARKER);
    }
    expect(spy.calls()).toBe(1); // 一发命中，不需要第二次
  });

  it('词间夹着标点与换行也能命中（真实正文里同一句话常被拆开）', async () => {
    const text = '前言。The broad filter\nfavors recall (3% of tokens) at cost.';
    const spy = { fetch: (async () => new Response(text, { headers: { 'content-type': 'text/plain' } })) as unknown as typeof fetch, calls: () => 1 };
    const r = await tool(spy).execute({ url: 'https://files.example.test/p', find: 'recall 3% of tokens' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('[命中第 1/1 处');
      expect(r.data).toContain('3% of tokens');
    }
  });

  it('未命中的出路按 offset 实况给（已经从头找就不许再说"归零"）', async () => {
    const r = await tool(scripted()).execute({ url: 'https://files.example.test/page', find: '绝不可能出现XYZ' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('全文没找到');
      expect(r.data).not.toContain('把 offset 归零');
    }
  });

  it('find 与 offset 合用＝从该位置起找；越界如实报未命中并给出路', async () => {
    const r = await tool(scripted()).execute(
      { url: 'https://files.example.test/page', find: MARKER, offset: BODY.length }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('从第');
      expect(r.data).toContain('把 offset 归零');
      expect(r.data).toContain('正文总长');
      expect(r.data).not.toContain('命中第');
    }
  });

  it('缓存副本同样支持 find：证明缓存存的是全量正文而不是窗口', async () => {
    const dir = await tempDir();
    const cache = new ResponseCache({ enabled: true, ttlMs: 60_000, maxEntries: 20, maxBytes: 4_000_000, dir });
    const spy = scripted();
    const fetcher = tool(spy, cache);
    const url = 'https://files.example.test/cached';
    const first = await fetcher.execute({ url }, ctx);          // 无 find：只回窗口，但全量进缓存
    expect(first.ok).toBe(true);
    const second = await fetcher.execute({ url, find: MARKER }, ctx);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.data).toContain('本地缓存命中');
      expect(second.data).toContain(MARKER);
    }
    expect(spy.calls()).toBe(1); // 第二次零网络也能定位——旧实现做不到这件事
  });

  it('全空白的 find 被拒：否则空正则处处命中，会把开头谎报成目标位置', async () => {
    const r = await tool(scripted()).execute({ url: 'https://files.example.test/page', find: '   ' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('find');}
  });
});
