import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FetchTool } from '../../src/implementations/tools/web/fetch-tool.js';
import { ResponseCache } from '../../src/implementations/cache/response-cache.js';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';

const ctx = { sessionId: 'test' };
const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tempCache(ttlMs = 60_000): Promise<ResponseCache> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-etag-'));
  created.push(dir);
  return new ResponseCache({ enabled: true, ttlMs, maxEntries: 50, maxBytes: 10_000_000, dir });
}

interface Captured { headers: Record<string, string> }

describe('FetchTool × ETag 条件再验证', () => {
  it('TTL 过期后带 If-None-Match；304 复用旧副本并刷新时间窗', async () => {
    const cache = await tempCache(30); // 30ms TTL：够测"新鲜→过期→再验证→重新新鲜"三段
    const captured: Captured[] = [];
    let calls = 0;
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, cache,
      fetchImpl: (async (_u: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        captured.push({ headers: (init?.headers ?? {}) as Record<string, string> });
        return calls === 1
          ? new Response('<html><body><p>版本一</p></body></html>', {
            status: 200, headers: { 'content-type': 'text/html', etag: '"v1"' },
          })
          : new Response(null, { status: 304 }); // 服务器：没变
      }) as typeof fetch,
    });

    const first = await tool.execute({ url: 'http://8.8.8.8/p' }, ctx);
    expect(first.ok && first.data).toContain('版本一');
    await new Promise((r) => setTimeout(r, 45)); // 让 30ms TTL 过期进再验证分支

    const second = await tool.execute({ url: 'http://8.8.8.8/p' }, ctx);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.data).toContain('304');
      expect(second.data).toContain('版本一'); // 正文来自本地副本
    }
    expect(captured[1]?.headers['If-None-Match']).toBe('"v1"');
    expect(captured[1]?.headers['if-modified-since']).toBeUndefined(); // ETag 优先

    // 304 刷新了时间窗：第三次（TTL 内）应零请求直接命中
    const third = await tool.execute({ url: 'http://8.8.8.8/p' }, ctx);
    expect(third.ok && third.data).toContain('本地缓存命中');
    expect(calls).toBe(2);
  });

  it('Last-Modified 兜底：无 ETag 时发 If-Modified-Since', async () => {
    const cache = await tempCache(1);
    const captured: Captured[] = [];
    let calls = 0;
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, cache,
      fetchImpl: (async (_u: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        captured.push({ headers: (init?.headers ?? {}) as Record<string, string> });
        return calls === 1
          ? new Response('<html><body>x</body></html>', {
            status: 200, headers: { 'content-type': 'text/html', 'last-modified': 'Tue, 01 Dec 2026 00:00:00 GMT' },
          })
          : new Response(null, { status: 304 });
      }) as typeof fetch,
    });
    await tool.execute({ url: 'http://8.8.8.8/q' }, ctx);
    await new Promise((r) => setTimeout(r, 10));
    await tool.execute({ url: 'http://8.8.8.8/q' }, ctx);
    expect(captured[1]?.headers['If-Modified-Since']).toBe('Tue, 01 Dec 2026 00:00:00 GMT');
  });

  it('再验证请求失败 → 降级返回旧副本（stale 优于无）', async () => {
    const cache = await tempCache(1);
    let calls = 0;
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, cache,
      fetchImpl: (async () => {
        calls += 1;
        if (calls === 1) {
          return new Response('<html><body><p>存货</p></body></html>', {
            status: 200, headers: { 'content-type': 'text/html', etag: '"e"' },
          });
        }
        throw new Error('offline');
      }) as typeof fetch,
    });
    await tool.execute({ url: 'http://8.8.8.8/r' }, ctx);
    await new Promise((r) => setTimeout(r, 10));
    const stale = await tool.execute({ url: 'http://8.8.8.8/r' }, ctx);
    expect(stale.ok).toBe(true);
    if (stale.ok) {
      expect(stale.data).toContain('再验证失败，返回本地旧副本');
      expect(stale.data).toContain('存货');
    }
  });

  it('内容有变（200 新正文）→ 缓存更新，不带旧指纹命中', async () => {
    const cache = await tempCache(1);
    let calls = 0;
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, cache,
      fetchImpl: (async () => {
        calls += 1;
        return new Response(`<html><body><p>第 ${calls} 版</p></body></html>`, {
          status: 200, headers: { 'content-type': 'text/html', etag: `"v${calls}"` },
        });
      }) as typeof fetch,
    });
    await tool.execute({ url: 'http://8.8.8.8/s' }, ctx);
    await new Promise((r) => setTimeout(r, 10));
    const changed = await tool.execute({ url: 'http://8.8.8.8/s' }, ctx);
    expect(changed.ok && changed.data).toContain('第 2 版');
    expect(changed.ok && changed.data).not.toContain('304');
  });
});
