import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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

async function tempCache(): Promise<ResponseCache> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-fetchcache-'));
  created.push(dir);
  return new ResponseCache({ enabled: true, ttlMs: 60_000, maxEntries: 50, maxBytes: 10_000_000, dir });
}

describe('FetchTool × 缓存', () => {
  it('同 URL 第二次走缓存，不再发网络请求', async () => {
    let hits = 0;
    const cache = await tempCache();
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, cache,
      fetchImpl: (async () => {
        hits += 1;
        return new Response('<html><body><p>正文内容</p></body></html>', {
          status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }) as typeof fetch,
    });

    const first = await tool.execute({ url: 'http://8.8.8.8/page' }, ctx);
    expect(first.ok).toBe(true);
    if (first.ok) {expect(first.data).toContain('正文内容');}
    expect(hits).toBe(1);

    const second = await tool.execute({ url: 'http://8.8.8.8/page' }, ctx);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.data).toContain('[本地缓存命中]');
      expect(second.data).toContain('正文内容');
    }
    expect(hits).toBe(1); // 第二次零网络
  });

  it('use_cache=false 跳过读取但仍发请求（拿最新内容）', async () => {
    let hits = 0;
    const cache = await tempCache();
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, cache,
      fetchImpl: (async () => {
        hits += 1;
        return new Response('<html><body><p>v1</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }) as typeof fetch,
    });
    await tool.execute({ url: 'http://8.8.8.8/a' }, ctx);
    const fresh = await tool.execute({ url: 'http://8.8.8.8/a', use_cache: false }, ctx);
    expect(hits).toBe(2);
    if (fresh.ok) {expect(fresh.data).not.toContain('缓存命中');}
  });

  it('缓存键含查询串与请求头：不同写法不串数据', async () => {
    let hits = 0;
    const cache = await tempCache();
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, cache,
      fetchImpl: (async () => {
        hits += 1;
        return new Response('<html><body><p>x</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }) as typeof fetch,
    });
    await tool.execute({ url: 'http://8.8.8.8/s?q=1' }, ctx);
    await tool.execute({ url: 'http://8.8.8.8/s?q=2' }, ctx);
    expect(hits).toBe(2);          // 不同查询各存各的
    await tool.execute({ url: 'http://8.8.8.8/s?q=1' }, ctx);
    expect(hits).toBe(2);          // q=1 命中缓存
  });

  it('非 2xx 不写缓存；失败后可重试', async () => {
    let fail = true;
    const cache = await tempCache();
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, cache,
      fetchImpl: (async () => fail
        ? new Response('nope', { status: 500 })
        : new Response('<html><body><p>ok</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch,
    });
    expect((await tool.execute({ url: 'http://8.8.8.8/x' }, ctx)).ok).toBe(false);
    fail = false;
    const retry = await tool.execute({ url: 'http://8.8.8.8/x' }, ctx);
    expect(retry.ok).toBe(true);
    if (retry.ok) {expect(retry.data).toContain('ok');}
  });

  it('偏移翻页走缓存：首拉存全文，二次 offset 零网络取中段', async () => {
    let hits = 0;
    const cache = await tempCache();
    const body = 'A'.repeat(1000) + 'MARKER' + 'B'.repeat(1000);
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true, cache,
      fetchImpl: (async () => {
        hits += 1;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });
      }) as typeof fetch,
    });
    const first = await tool.execute({ url: 'http://8.8.8.8/long', max_chars: 50 }, ctx);
    expect(first.ok).toBe(true);
    if (first.ok) {expect(first.data).toContain('[已截断，超出');}

    const paged = await tool.execute({ url: 'http://8.8.8.8/long', offset: 999, max_chars: 20 }, ctx);
    expect(paged.ok).toBe(true);
    if (paged.ok) {
      expect(paged.data).toContain('[本地缓存命中]');
      expect(paged.data).toContain('[偏移 999]');
      expect(paged.data).toContain('MARKER'); // 中段内容可达（缓存存的是全量）
    }
    expect(hits).toBe(1); // 翻页零网络
  });

  it('未注入缓存时行为不变（不报错、不缓存）', async () => {
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore', allowPrivate: true,
      fetchImpl: (async () => new Response('<html><body><p>y</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch,
    });
    const result = await tool.execute({ url: 'http://8.8.8.8/y' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data).not.toContain('缓存');}
  });
});

describe('ResponseCache 键形状闸（pathFor 唯一单点）', () => {
  async function tempDirCache(): Promise<{ cache: ResponseCache; dir: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'myharness-keygate-'));
    created.push(dir);
    return { cache: new ResponseCache({ enabled: true, ttlMs: 60_000, maxEntries: 50, maxBytes: 10_000_000, dir }), dir };
  }

  it('畸形键（含路径形态）一切读写视为无此条目，绝不触达文件系统', async () => {
    const { cache, dir } = await tempDirCache();
    const evil = '../../etc/passwd';
    expect(await cache.entry(evil)).toBeUndefined();
    expect(await cache.get(evil)).toBeUndefined();
    expect(await cache.raw(evil)).toBeUndefined();
    expect(await cache.remove(evil)).toBe(false);
    await cache.touch(evil);                       // 不抛不写
    await cache.set(evil, 'lbl', 'body');          // 丢弃：目录里不该多出任何东西
    const { readdir } = await import('node:fs/promises');
    expect((await readdir(dir)).filter((n) => n.includes('passwd'))).toEqual([]);
    // 正常键不受影响
    const ok = ResponseCache.key('ns', ['a']);
    await cache.set(ok, 'lbl', 'x');
    expect(await cache.get(ok)).toBe('x');
  });

  it('list 不把非键形状的杂物 *.json 当条目', async () => {
    const { cache, dir } = await tempDirCache();
    const real = ResponseCache.key('ns', ['r']);
    await cache.set(real, 'label-real', '正文');
    // 用户手放的、甚至内容碰巧是合法记录形状的 notes.json，也不算条目。
    await writeFile(`${dir}/notes.json`, JSON.stringify({ key: 'notes', label: 'x', storedAt: 1, expiresAt: 1e12, body: 'junk' }), 'utf8');
    const rows = await cache.list();
    expect(rows.map((r) => r.key)).toEqual([real]);
  });
});
