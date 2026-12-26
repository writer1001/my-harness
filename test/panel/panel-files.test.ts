/**
 * panel-files.test.ts —— 产物文件的类型判定与响应头必须同口径
 *
 * 为什么单独钉这一条：面板里有两张扩展名表——`viewerOf` 决定"能不能在页面里内嵌播放"，
 * MIME 表决定"浏览器收到什么 content-type"。只往其中一张加扩展名的后果是静默的：
 * 产物页把文件判成图片、却按 octet-stream 下发，浏览器直接下载，页面里什么都不显示。
 * 这个测试遍历 viewerOf 认得的扩展名，逐个走真实的 serveFile，要求类型族一致。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/loader.js';
import { maskKey, serveFile, viewerOf, type CacheRow, type PanelContext } from '../../src/panel/api.js';
import { cachePage } from '../../src/panel/views.js';
import type { Readable } from 'node:stream';

let root = '';
let ctx: PanelContext;

const IMAGE = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif'];
const AUDIO = ['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.opus', '.aac'];
const VIDEO = ['.mp4', '.webm', '.mkv', '.mov', '.avi'];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'myharness-panel-files-'));
  const config = await loadConfig('config.example.json');
  ctx = { traceDir: join(root, 'traces'), root, cache: config.cache, config, configPath: join(root, 'config.json') };
  await mkdir(join(root, 'output'), { recursive: true });
  // 每个扩展名造一个有内容的小文件：serveFile 只认在盘普通文件。
  for (const ext of [...IMAGE, ...AUDIO, ...VIDEO, '.pdf', '.txt', '.qqq']) {
    await writeFile(join(root, `output/sample${ext}`), 'x'.repeat(64), 'utf8');
  }
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 跑一次文件响应，收集状态码、响应头与字节数（serveFile 的写出侧就是这三个事实）。 */
async function respond(path: string, range?: string): Promise<{ status: number; headers: Record<string, string>; bytes: number }> {
  const chunks: Buffer[] = [];
  let status = 0;
  let headers: Record<string, string> = {};
  // 必须等流读完再断言字节数：createReadStream 的数据是异步到达的，不等就是拿 0 比大小。
  const done = new Promise<void>((resolvePromise) => {
    const write = (code: number, h: Record<string, string>, body: Readable): void => {
      status = code; headers = h;
      // 拒绝响应体是字符串流（Readable.from(['文本'])），文件流才是 Buffer：两者都要能计数。
      body.on('data', (c: string | Buffer) => {chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));});
      body.on('end', () => {resolvePromise();});
      body.on('close', () => {resolvePromise();});
      body.on('error', () => {resolvePromise();});
    };
    void serveFile(ctx, path, range, (code, h, body) => { write(code, h, body as Readable); }).catch(() => {resolvePromise();});
  });
  await done;
  return { status, headers, bytes: Buffer.concat(chunks).length };
}

describe('viewerOf 与 content-type 的一致性', () => {
  const expectFamily = async (exts: readonly string[], family: string, kind: string): Promise<void> => {
    for (const ext of exts) {
      const path = `output/sample${ext}`;
      expect(viewerOf(path), `${ext} 应判为 ${kind}`).toBe(kind);
      const r = await respond(path);
      expect(r.status, `${ext} 应在盘`).toBe(200);
      const type = r.headers['content-type'] ?? '';
      expect(type, `${ext} 的 content-type "${type}" 与 viewerOf(${kind}) 不符：两张表漂移了`).not.toBe('application/octet-stream');
      expect(type.startsWith(family), `${ext} → ${type} 应以 ${family}/ 开头`).toBe(true);
    }
  };

  it('图片类：判成 image 就必须以 image/ 下发', () => expectFamily(IMAGE, 'image/', 'image'));
  it('音频类：判成 audio 就必须以 audio/ 下发', () => expectFamily(AUDIO, 'audio/', 'audio'));
  it('视频类：判成 video 就必须以 video/ 下发', () => expectFamily(VIDEO, 'video/', 'video'));

  it('pdf 单独成族；未知扩展名既不冒充也不报错', async () => {
    expect(viewerOf('output/sample.pdf')).toBe('pdf');
    expect((await respond('output/sample.pdf')).headers['content-type']).toBe('application/pdf');
    expect(viewerOf('output/sample.qqq')).toBe('other');
    expect((await respond('output/sample.qqq')).headers['content-type']).toBe('application/octet-stream');
  });

  it('HTML 产物按纯文本下发：内联渲染等于把被爬页面的脚本放到面板同源执行', async () => {
    await writeFile(join(root, 'output', 'page.html'), '<script>alert(1)</script>', 'utf8');
    const r = await respond('output/page.html');
    expect(r.headers['content-type']).toContain('text/plain');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
  });
});

describe('Range 语义', () => {
  it('前缀区间 206 且长度正确；后缀 range 取末尾 N 字节', async () => {
    const head = await respond('output/sample.txt', 'bytes=0-9');
    expect(head.status).toBe(206);
    expect(head.bytes).toBe(10);
    expect(head.headers['content-range']).toBe('bytes 0-9/64');
    const tail = await respond('output/sample.txt', 'bytes=-8');
    expect(tail.status).toBe(206);
    expect(tail.bytes).toBe(8);
    expect(tail.headers['content-range']).toBe('bytes 56-63/64');
  });

  it('两侧皆空的 bytes=- 是非法区间：发整份 200，不冒充 206', async () => {
    const r = await respond('output/sample.txt', 'bytes=-');
    expect(r.status).toBe(200);
    expect(r.bytes).toBe(64);
    expect(r.headers['content-range']).toBeUndefined();
  });

  it('起点越界 416；无 Range 头走 200 全量', async () => {
    expect((await respond('output/sample.txt', 'bytes=999-1000')).status).toBe(416);
    expect((await respond('output/sample.txt')).status).toBe(200);
  });

  it('白名单外的路径根本读不到（顶层目录闸作用在归一化落点上）', async () => {
    expect((await respond('config.json')).status).toBe(403);
    expect((await respond('output/../config.json')).status).toBe(403);
  });
});

describe('maskKey', () => {
  it('长密钥只露末四位；短密钥一律不露（回归：slice(-4) 会把 4 字符密钥整体显示出来）', () => {
    expect(maskKey('sk-abcdefgh1234')).toBe('••••1234');
    expect(maskKey('abcd')).toBe('••••');
    expect(maskKey('12345678')).toBe('••••');
    expect(maskKey('')).toBe('（未配）');
    for (const short of ['a', 'ab', 'abcd', 'abcdefgh']) {expect(maskKey(short)).not.toContain(short);}
  });
});

describe('缓存页的新鲜度标色', () => {
  /** 配色是语义约定而不是装饰：暖色在本仓只留给警告，而过期下次请求就会条件再验证。 */
  it('借用会话状态的琥珀类表示"过期"是分错的：这里只准用中性点', () => {
    const now = Date.now();
    const rows: CacheRow[] = [
      { key: 'a', label: 'http://x.test/a', storedAt: now, expiresAt: now + 60_000, bytes: 10, fresh: true },
      { key: 'b', label: 'http://x.test/b', storedAt: now, expiresAt: now - 60_000, bytes: 20, fresh: false },
    ];
    const html = cachePage({ rows, total: 2, page: 1, pages: 1 }, '/tmp/cache', { q: '', since: '' }, () => '?');
    expect(html).toContain('dot-fresh');
    expect(html).toContain('dot-stale');
    // 注意要断言完整的 class 写法：内联 CSS 本来就定义了 .s-max_turns，只查子串永远为真。
    expect(html).not.toContain('class="status s-max_turns"');
    expect(html).not.toContain('class="status s-stop"');
    expect(html).toContain('新鲜');
    expect(html).toContain('过期');
  });
});
