import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileDownloadTool } from '../../src/implementations/tools/download/file-download-tool.js';
import { readManifest } from '../../src/implementations/tools/support/manifest.js';

const created: string[] = [];
const ctx = { sessionId: 'test' };

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-dl-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeTool(root: string, body: string, headers: Record<string, string>, onFetch?: () => void): FileDownloadTool {
  return new FileDownloadTool({ robotsDefault: 'respect', viaProxy: false,
    root,
    fetchImpl: (async (input: RequestInfo | URL) => {
      // robots 探测（respect 默认开）统一回 404 = fail-open 放行，不计入内容下载次数。
      if (String(input).endsWith('/robots.txt')) {return new Response('', { status: 404 });}
      onFetch?.();
      return new Response(body, { status: 200, headers });
    }) as typeof fetch,
  });
}

describe('FileDownloadTool（file-download）落盘与护栏', () => {
  it('显式 filename 原样落盘并回报大小', async () => {
    const root = await tempRoot();
    const t = makeTool(root, 'binary-content', { 'content-type': 'application/octet-stream' });
    const result = await t.execute({ url: 'http://8.8.8.8/a.bin', filename: 'output/other/a.bin' }, ctx);
    expect(result.ok).toBe(true);
    expect(await readFile(join(root, 'output/other/a.bin'), 'utf8')).toBe('binary-content');
  });

  it('显式 filename 不得落到 output/ 之外（否则绕过布局、面板与治理都看不见）', async () => {
    const root = await tempRoot();
    const t = makeTool(root, 'x', { 'content-type': 'application/octet-stream' });
    for (const bad of ['work/a.bin', 'scratch/a.bin', 'a.bin']) {
      const r = await t.execute({ url: 'http://8.8.8.8/a.bin', filename: bad }, ctx);
      expect(r.ok).toBe(false);
      if (!r.ok) {expect(r.error).toContain('output/');}
    }
  });

  it('缺省 filename 按类型自动归位（output/audio/）', async () => {
    const root = await tempRoot();
    const t = makeTool(root, 'audio-bytes', { 'content-type': 'audio/mpeg' });
    const result = await t.execute({ url: 'http://8.8.8.8/media/song.mp3' }, ctx);
    expect(result.ok).toBe(true);
    expect(result.ok && result.data).toContain('output/audio/song.mp3');
    expect(await readFile(join(root, 'output/audio/song.mp3'), 'utf8')).toBe('audio-bytes');
  });

  it('扩展名与 MIME 不一致时听 MIME 的（按真实类型归位）', async () => {
    const root = await tempRoot();
    const t = makeTool(root, 'video-bytes', { 'content-type': 'video/mp4' });
    const result = await t.execute({ url: 'http://8.8.8.8/trick.mp3' }, ctx);
    expect(result.ok && result.data).toContain('output/video/trick.mp3');
  });

  it('批量任务：job 聚目录 output/jobs/<job>/<kind>/', async () => {
    const root = await tempRoot();
    const t = makeTool(root, 'zipbytes', { 'content-type': 'application/zip' });
    const result = await t.execute({ url: 'http://8.8.8.8/set01.zip', job: 'S01 素材' }, ctx);
    expect(result.ok && result.data).toContain('output/jobs/s01/archives/set01.zip');
    await stat(join(root, 'output/jobs/s01/archives/set01.zip')); // 目录确实建出来了
  });

  it('HTML 响应被拒绝（应走 web-fetch）', async () => {
    const root = await tempRoot();
    const t = makeTool(root, '<html></html>', { 'content-type': 'text/html' });
    const result = await t.execute({ url: 'http://8.8.8.8/page', filename: 'output/x.bin' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('HTML');}
  });

  it('超过 max_mb 中断并删除半成品', async () => {
    const root = await tempRoot();
    const t = makeTool(root, 'x'.repeat(1_100_000), { 'content-type': 'application/octet-stream' });
    const result = await t.execute({ url: 'http://8.8.8.8/big.bin', filename: 'output/big.bin', max_mb: 1 }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('超过上限');}
    await expect(stat(join(root, 'output/big.bin'))).rejects.toThrow();
  });

  it('越出项目根的 filename 被拒', async () => {
    const root = await tempRoot();
    const t = makeTool(root, 'x', { 'content-type': 'application/octet-stream' });
    expect((await t.execute({ url: 'http://8.8.8.8/a.bin', filename: '../escape.bin' }, ctx)).ok).toBe(false);
  });
});

describe('FileDownloadTool 清单记账与去重', () => {
  it('成功后写 output/manifest.jsonl 一条账', async () => {
    const root = await tempRoot();
    const t = makeTool(root, 'abc', { 'content-type': 'image/png' });
    await t.execute({ url: 'http://8.8.8.8/pic.png' }, ctx);
    const entries = await readManifest(root);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      via: 'file-download', url: 'http://8.8.8.8/pic.png',
      path: 'output/images/pic.png', kind: 'images', bytes: 3,
    });
  });

  it('同一 URL 第二次直接复用，不再发请求', async () => {
    const root = await tempRoot();
    let fetches = 0;
    const t = makeTool(root, 'same', { 'content-type': 'audio/flac' }, () => {fetches += 1;});
    const first = await t.execute({ url: 'http://8.8.8.8/a.flac' }, ctx);
    const second = await t.execute({ url: 'http://8.8.8.8/a.flac' }, ctx);
    expect(fetches).toBe(1);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.data).toContain('已下过，复用现有文件');
      expect(second.data).toContain('overwrite=true');
    }
    expect(first.ok && first.data).toContain('已下载');
  });

  it('文件被删掉后不算命中，会重下', async () => {
    const root = await tempRoot();
    let fetches = 0;
    const t = makeTool(root, 'again', { 'content-type': 'text/csv' }, () => {fetches += 1;});
    await t.execute({ url: 'http://8.8.8.8/data.csv' }, ctx);
    await rm(join(root, 'output/data/data.csv'));
    await t.execute({ url: 'http://8.8.8.8/data.csv' }, ctx);
    expect(fetches).toBe(2);
  });

  it('overwrite=true 强制重下', async () => {
    const root = await tempRoot();
    let fetches = 0;
    const t = makeTool(root, 'v2', { 'content-type': 'application/json' }, () => {fetches += 1;});
    await t.execute({ url: 'http://8.8.8.8/api.json' }, ctx);
    await t.execute({ url: 'http://8.8.8.8/api.json', overwrite: true }, ctx);
    expect(fetches).toBe(2);
    expect(await readFile(join(root, 'output/data/api.json'), 'utf8')).toBe('v2');
  });

  it('显式指定 filename 时不做去重（用户要的就是那个路径）', async () => {
    const root = await tempRoot();
    let fetches = 0;
    const t = makeTool(root, 'x', { 'content-type': 'application/octet-stream' }, () => {fetches += 1;});
    await t.execute({ url: 'http://8.8.8.8/a.bin', filename: 'custom/a.bin' }, ctx);
    await t.execute({ url: 'http://8.8.8.8/a.bin', filename: 'custom/a.bin' }, ctx);
    expect(fetches).toBe(2);
  });
});

describe('FileDownloadTool robots 礼貌闸门（默认 respect）', () => {
  function robotsTool(root: string, robotsBody: string, robotsDefault?: 'respect' | 'ignore'): FileDownloadTool {
    return new FileDownloadTool({ robotsDefault: 'respect', viaProxy: false,
      root,
      ...(robotsDefault !== undefined ? { robotsDefault } : {}),
      fetchImpl: (async (input: RequestInfo | URL) => String(input).endsWith('/robots.txt')
        ? new Response(robotsBody, { status: 200 })
        : new Response('PAYLOAD', { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch,
    });
  }

  it('路径被 Disallow 即拒，不发下载请求', async () => {
    const root = await tempRoot();
    const t = robotsTool(root, 'User-agent: *\nDisallow: /secret');
    const r = await t.execute({ url: 'http://8.8.8.8/secret/a.png', filename: 'a.png' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('robots.txt');}
  });

  it('robots 检查先于清单复用：被禁 URL 即便本地有旧副本也拒绝', async () => {
    const root = await tempRoot();
    // 先放行下一份（Disallow 空值 = 全放行）
    const t1 = robotsTool(root, 'User-agent: *\nDisallow:');
    expect((await t1.execute({ url: 'http://8.8.8.8/pic.png' }, ctx)).ok).toBe(true);
    // 换成禁抓的 robots，同 URL 再请求：必须拒绝而不是复用旧副本
    const t2 = robotsTool(root, 'User-agent: *\nDisallow: /');
    const r = await t2.execute({ url: 'http://8.8.8.8/pic.png' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('robots.txt');}
  });

  it('ignore 模式完全跳过 robots 探测', async () => {
    const root = await tempRoot();
    let robotsProbes = 0;
    const t = new FileDownloadTool({ viaProxy: false,
      root, robotsDefault: 'ignore',
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/robots.txt')) {robotsProbes += 1;}
        return new Response('PAYLOAD', { status: 200, headers: { 'content-type': 'image/png' } });
      }) as typeof fetch,
    });
    const r = await t.execute({ url: 'http://8.8.8.8/pic.png' }, ctx);
    expect(r.ok).toBe(true);
    expect(robotsProbes).toBe(0);
  });
});
