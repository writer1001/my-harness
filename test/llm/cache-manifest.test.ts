import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ResponseCache, isCacheableContentType } from '../../src/implementations/cache/response-cache.js';
import {
  appendManifest, findExistingDownload, MANIFEST_REL_PATH, readManifest,
} from '../../src/implementations/tools/support/manifest.js';

const created: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-cache-'));
  created.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function cache(dir: string, over: { ttlMs?: number; maxEntries?: number; maxBytes?: number } = {}): ResponseCache {
  return new ResponseCache({
    enabled: true,
    ttlMs: over.ttlMs ?? 60_000,
    maxEntries: over.maxEntries ?? 100,
    maxBytes: over.maxBytes ?? 10 * 1024 * 1024,
    dir,
  });
}

/** 测试键一律走真厂：pathFor 有形状闸后，手拼字面量再也不是合法键。 */
const K = (label: string): string => ResponseCache.key('test', [label]);

describe('ResponseCache', () => {
  it('键稳定：同要素同键、异要素异键；命名空间隔离', () => {
    const a = ResponseCache.key('web-fetch', ['GET', 'http://x.test']);
    expect(a).toBe(ResponseCache.key('web-fetch', ['GET', 'http://x.test']));
    expect(a).not.toBe(ResponseCache.key('web-fetch', ['HEAD', 'http://x.test']));
    expect(a).not.toBe(ResponseCache.key('web-search', ['GET', 'http://x.test']));
    expect(a).toHaveLength(32);
  });

  it('写入后可读回，落盘为单条 JSON', async () => {
    const dir = await tempDir();
    const c = cache(dir);
    const k1 = K('a');
    await c.set(k1, 'http://x.test/a', '正文内容');
    expect(await c.get(k1)).toBe('正文内容');
    expect(await stat(join(dir, `${k1}.json`))).toBeTruthy();
    expect(await c.get(K('missing'))).toBeUndefined();
  });

  it('TTL 过期视为未命中', async () => {
    const dir = await tempDir();
    const c = cache(dir, { ttlMs: 1 });
    const k2 = K('t');
    await c.set(k2, 'x', 'body');
    await new Promise((r) => setTimeout(r, 10));
    expect(await c.get(k2)).toBeUndefined();
  });

  it('超条目上限淘汰最旧；单条超体积在盘点时被清掉（上限是硬约束）', async () => {
    const dir = await tempDir();
    const c = cache(dir, { maxEntries: 2 });
    const ka = K('a');
    const kb = K('b');
    const kc = K('c');
    for (const key of [ka, kb, kc]) {
      await c.set(key, key, 'x'.repeat(10));
      await new Promise((r) => setTimeout(r, 30)); // mtime 严格递增，确保淘旧方向确定
    }
    await c.settle();
    expect(await c.size()).toBeLessThanOrEqual(2);
    expect(await c.get(ka)).toBeUndefined();          // 最旧的被淘汰
    expect(await c.get(kb)).toBe('x'.repeat(10));    // 中位仍在（上限 2 = 保 b/c）
    expect(await c.get(kc)).toBe('x'.repeat(10));

    // 单条就超字节上限：周期盘点会把它自己清掉——宁可下次重拉，也不突破上限。
    const byBytes = cache(dir, { maxEntries: 999, maxBytes: 200 });
    const kbig = K('big');
    await byBytes.set(kbig, 'big', 'y'.repeat(300));
    await byBytes.settle();
    expect(await byBytes.get(kbig)).toBeUndefined();
  }, 20_000);

  it('坏文件不炸，视为未命中', async () => {
    const dir = await tempDir();
    const c = cache(dir);
    const bad = K('bad');
    await writeFile(join(dir, `${bad}.json`), '{不是 JSON', 'utf8');
    expect(await c.get(bad)).toBeUndefined();
  });

  it('enabled=false 时 fromConfig 返回 undefined', () => {
    const dir = '/tmp/whatever';
    expect(ResponseCache.fromConfig({ enabled: false, ttlMs: 1, maxEntries: 1, maxBytes: 1, dir })).toBeUndefined();
    expect(ResponseCache.fromConfig({ enabled: true, ttlMs: 1, maxEntries: 1, maxBytes: 1, dir })).toBeDefined();
  });

  it('list/raw（面板视图）：元数据降序、raw 无视 TTL 可读', async () => {
    const dir = await tempDir();
    const c = cache(dir, { ttlMs: 60_000 });
    const k1 = K('l1');
    const k2 = K('l2');
    await c.set(k1, 'http://a', '正文一');
    await new Promise((r) => setTimeout(r, 5));
    await c.set(k2, 'http://b', '正文二');

    const rows = await c.list();
    expect(rows.map((r) => r.key)).toEqual([k2, k1]);                // storedAt 降序
    expect(rows[0]).toMatchObject({ label: 'http://b', fresh: true });
    expect(rows[0]?.bytes).toBeGreaterThan(0);

    // 过期后 get 拿不到，raw（面板查看）仍可读——两者语义不同。
    const shortLived = cache(await tempDir(), { ttlMs: 1 });
    const k3 = K('l3');
    await shortLived.set(k3, 'http://x', '旧正文');
    await new Promise((r) => setTimeout(r, 10));
    expect(await shortLived.get(k3)).toBeUndefined();
    expect((await shortLived.raw(k3))?.body).toBe('旧正文');
    expect((await shortLived.list())[0]).toMatchObject({ key: k3, fresh: false });
  });

  it('stats 报条目与体积；clear 只删 *.json 并返回删除数；目录不存在均零', async () => {
    const missing = cache(join(await tempDir(), 'no-such'));
    expect(await missing.stats()).toEqual({ entries: 0, bytes: 0 });
    expect(await missing.clear()).toBe(0);

    const dir = await tempDir();
    const c = cache(dir);
    await c.set(K('s1'), 'u1', '正文一');
    await c.set(K('s2'), 'u2', '正文二');
    await writeFile(join(dir, 'keep.txt'), '非缓存文件', 'utf8');

    const st = await c.stats();
    expect(st.entries).toBe(2);
    expect(st.bytes).toBeGreaterThan(0);

    expect(await c.clear()).toBe(2);
    expect(await c.stats()).toEqual({ entries: 0, bytes: 0 });
    // 目录里非缓存形态的文件不受波及（只清条目，不清杂物）。
    expect(await readFile(join(dir, 'keep.txt'), 'utf8')).toBe('非缓存文件');
  });
});

describe('isCacheableContentType', () => {
  it('文本类可缓存，二进制不缓存', () => {
    expect(isCacheableContentType('text/html; charset=utf-8')).toBe(true);
    expect(isCacheableContentType('application/json')).toBe(true);
    expect(isCacheableContentType('image/png')).toBe(false);
    expect(isCacheableContentType('application/octet-stream')).toBe(false);
    expect(isCacheableContentType('')).toBe(false);
  });
});

describe('manifest 记账与去重', () => {
  it('追加多行、读回全量、按 URL 命中已存在文件', async () => {
    const root = await tempDir();
    await writeFile(join(root, 'output', 'audio', 'a.mp3'), 'bytes', 'utf8').catch(async () => {
      await (await import('node:fs/promises')).mkdir(join(root, 'output', 'audio'), { recursive: true });
      await writeFile(join(root, 'output', 'audio', 'a.mp3'), 'bytes', 'utf8');
    });
    await appendManifest(root, {
      at: new Date().toISOString(), via: 'file-download', url: 'http://x.test/a.mp3',
      path: 'output/audio/a.mp3', bytes: 5, kind: 'audio',
    });
    await appendManifest(root, {
      at: new Date().toISOString(), via: 'media-download', url: 'http://x.test/b.mp4',
      path: 'output/jobs/s01/video/b.mp4', bytes: 9, kind: 'video', job: 's01',
    });

    const entries = await readManifest(root);
    expect(entries).toHaveLength(2);
    expect(entries[1]?.job).toBe('s01');

    const hit = await findExistingDownload(root, 'http://x.test/a.mp3');
    expect(hit?.entry.kind).toBe('audio');
    expect(await findExistingDownload(root, 'http://x.test/未记过的')).toBeUndefined();
  });

  it('文件被删除后不再算命中（清单与磁盘一致才复用）', async () => {
    const root = await tempDir();
    await (await import('node:fs/promises')).mkdir(join(root, 'output'), { recursive: true });
    const file = join(root, 'output', 'gone.png');
    await writeFile(file, 'x', 'utf8');
    await appendManifest(root, {
      at: new Date().toISOString(), via: 'web-render', url: 'http://x.test/p',
      path: 'output/gone.png', bytes: 1, kind: 'images',
    });
    expect(await findExistingDownload(root, 'http://x.test/p')).toBeDefined();
    await rm(file);
    expect(await findExistingDownload(root, 'http://x.test/p')).toBeUndefined();
  });

  it('清单缺失时返回空且不抛；路径约定为 output/manifest.jsonl', async () => {
    const root = await tempDir();
    expect(await readManifest(root)).toEqual([]);
    expect(MANIFEST_REL_PATH).toBe('output/manifest.jsonl');
  });

  it('半行 JSON 被跳过（账本坏了不炸主流程）', async () => {
    const root = await tempDir();
    await (await import('node:fs/promises')).mkdir(join(root, 'output'), { recursive: true });
    await writeFile(join(root, MANIFEST_REL_PATH),
      '{"at":"t","via":"file-download","url":"u1","path":"p1","bytes":1,"kind":"text"}\n{"坏行\n', 'utf8');
    const entries = await readManifest(root);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.url).toBe('u1');
  });
});
