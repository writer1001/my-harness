import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RenderTool } from '../../src/implementations/tools/web/render-tool.js';

const ctx = { sessionId: 'test' };
const created: string[] = [];

/** 内容由 JS 写入的空壳页：直接抓源码只有 "before"，渲染后才是 RENDERED_VIA_JS。 */
const SPA_HTML = `<!doctype html><html><body><div id="app">before</div>`
  + `<script>setTimeout(() => { document.getElementById('app').textContent = 'RENDERED_VIA_JS';`
  + ` const late = document.createElement('p'); late.className = 'late'; late.textContent = 'LATE_NODE';`
  + ` document.body.appendChild(late); }, 100);</script></body></html>`;

/** 宿主页：主体在内嵌 iframe（老派内嵌架构，如邮件预览/播放器容器）。 */
const FRAME_HOST = `<!doctype html><html><body><h1>outer</h1>`
  + `<iframe id="f" src="/inner" style="width:600px;height:200px"></iframe></body></html>`;

/** iframe 内容页：同样靠 JS 渲染，验证钻取后仍能拿到执行后内容。 */
const FRAME_INNER = `<!doctype html><html><body><div id="i">idle</div>`
  + `<script>setTimeout(() => { document.getElementById('i').textContent = 'INNER_READY'; }, 80);</script></body></html>`;

let server: http.Server;
let origin: string;
let rawHtml = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    const path = req.url ?? '/';
    if (path === '/with-frame') {res.end(FRAME_HOST); return;}
    if (path === '/chart') {
      // 图片线索故意放在大量 script 之后：按文档顺序截断时它们必然落在截断之外。
      const scripts = '<script src="/s.js"></script>'.repeat(400);
      res.end(`<!doctype html><html><head><meta property="og:image" content="/img/adam_charts.png">`
        + `${scripts}</head><body><img src="img/inline.png" alt="chart"><p>CHART</p></body></html>`);
      return;
    }
    if (path === '/inner') {res.end(FRAME_INNER); return;}
    if (path === '/whoami') {
      // 回显浏览器带来的 Cookie 头：验证登录态注入是否生效。
      res.end(`<html><body><p>cookies: ${req.headers.cookie ?? 'NONE'}</p></body></html>`);
      return;
    }
    res.end(SPA_HTML);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  rawHtml = await fetch(origin).then((r) => r.text());
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** 起一个指向临时 root、放行 127.0.0.1 测试服务器的工具实例。 */
async function localTool(extra: { defaultCookiesFile?: string; proxy?: string } = {}): Promise<{ tool: RenderTool; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'myharness-render-'));
  created.push(root);
  return { tool: new RenderTool({ viaProxy: false, root, allowPrivate: true, robotsDefault: 'ignore', ...extra }), root };
}

describe('RenderTool（web-render）参数与安全（不启浏览器）', () => {
  const tool = new RenderTool({ robotsDefault: 'respect', viaProxy: false }); // 默认 allowPrivate:false

  it('坏 URL / 非 http(s) 协议 / 私有地址 → 执行前拒绝', async () => {
    await expect(tool.execute({ url: 'not-a-url' }, ctx)).resolves.toMatchObject({ ok: false });
    await expect(tool.execute({ url: 'file:///etc/passwd' }, ctx)).resolves.toMatchObject({ ok: false });
    const privateResult = await tool.execute({ url: 'http://127.0.0.1/' }, ctx);
    expect(privateResult.ok).toBe(false);
    if (!privateResult.ok) {expect(privateResult.error).toContain('private networks');}
  });

  it('screenshot 文件名必须 .png', async () => {
    const result = await tool.execute({ url: 'https://example.test/', mode: 'screenshot', filename: 'a.jpg' }, ctx);
    expect(result.ok).toBe(false);
  });
});

describe('RenderTool 真实渲染（本地 JS 空壳页）', () => {
  it('proxy 配了就真的走代理：不可解析的主机经由本地正向代理取回内容', async () => {
    // 正向代理：按 HTTP/1.1 代理语义服务绝对形式 URI（GET http://host/path），不转发上游。
    // 目标主机故意用不可解析的 .invalid：能拿到内容就是“没自己解析、交给了代理”的硬证据。
    const seen: string[] = [];
    const proxy = http.createServer((req, res) => {
      seen.push(req.url ?? '');
      res.setHeader('content-type', 'text/html');
      res.end('<!doctype html><html><body><h1>VIA_PROXY</h1></body></html>');
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const proxyOrigin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    try {
      const { tool } = await localTool({ proxy: proxyOrigin });
      const result = await tool.execute({ url: 'http://unresolvable-host.invalid/page' }, ctx);
      expect(result.ok).toBe(true);
      if (result.ok) {expect(result.data).toContain('VIA_PROXY');}
      expect(seen[0]).toBe('http://unresolvable-host.invalid/page');
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
    }
  }, 60_000);

  it('html 模式附图片资源清单：截断不丢 og:image 与 img（图中读数题的关键线索）', async () => {
    const { tool } = await localTool();
    // max_chars 极小：正文全被截断，清单仍应从完整 html 抽出。
    const result = await tool.execute({ url: `${origin}/chart`, mode: 'html', max_chars: 50 }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('本页图片资源');
      expect(result.data).toContain(`${origin}/img/adam_charts.png`);
      expect(result.data).toContain(`${origin}/img/inline.png`);
      expect(result.data).toContain('image-view');
      // img 的 alt 文案应附在清单里：它是“这张图在讲什么”的最短描述。
      expect(result.data).toContain('└ chart');
    }
  }, 60_000);

  it('html 模式超长时正文窗口对准 <body> 起点：head 脚本不把正文挤出窗口', async () => {
    const { tool } = await localTool();
    // /chart 页 head 里有 400 个 <script>（远超窗口），正文 <body> 有 <p>CHART</p>。
    // 旧逻辑从头截断只能看到 script；修复后从 <body> 起，正文应进入窗口。
    const result = await tool.execute({ url: `${origin}/chart`, mode: 'html', max_chars: 200 }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('CHART');
      expect(result.data).toContain('已省略');
    }
  }, 60_000);

  it('html 模式超长且 wait_selector 命中：正文窗口从目标元素起展示', async () => {
    const { tool } = await localTool();
    // 目标元素在正文中部：从它起展示，才能看到其后的内容而非页面外壳。
    const result = await tool.execute({ url: `${origin}/chart`, mode: 'html', max_chars: 120, wait_selector: 'img' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('CHART');  // <img> 后的 <p> 在目标元素之后
      expect(result.data).toContain('从 wait_selector 命中元素起展示');
    }
  }, 60_000);

  it('text 模式拿到 JS 执行后的内容（原始 HTML 里没有）', async () => {
    const { tool } = await localTool();
    const result = await tool.execute({ url: origin, wait_selector: '.late', extra_wait_ms: 100 }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('RENDERED_VIA_JS');
      expect(result.data).toContain('LATE_NODE');
      expect(result.data).toContain('HTTP 200');
    }
    // 对照组：<p class="late"> 节点只能由 JS 运行时创建，原始源码里必不存在。
    expect(rawHtml).not.toContain('<p class="late"');
  }, 60_000);

  it('screenshot 模式落盘 PNG 并回报相对路径', async () => {
    const { tool, root } = await localTool();
    const result = await tool.execute({ url: origin, mode: 'screenshot', filename: 'output/shots/page.png' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('output/shots/page.png');
      const png = await readFile(join(root, 'output/shots/page.png'));
      expect(png.subarray(1, 4).toString('ascii')).toBe('PNG');
      expect(png.length).toBeGreaterThan(1_000);
    }
  }, 60_000);

  it('frame_selector 钻取 iframe：取到子框架 JS 渲染后的内容', async () => {
    const { tool } = await localTool();
    const result = await tool.execute({ url: `${origin}/with-frame`, frame_selector: '#f', extra_wait_ms: 200 }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('INNER_READY'); // 子框架内容
      expect(result.data).toContain('HTTP 200');
    }
  }, 60_000);

  it('frame_selector 指向非 iframe 元素 → 明确报错', async () => {
    const { tool } = await localTool();
    const result = await tool.execute({ url: `${origin}/with-frame`, frame_selector: 'h1' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('不是可访问的 iframe');}
  }, 60_000);

  it('cookies 注入 Netscape 文件后站点可见登录态', async () => {
    const { tool, root } = await localTool();
    const cookieFile = join(root, 'cookies.txt');
    await writeFile(cookieFile, [
      '# Netscape HTTP Cookie File',
      '127.0.0.1\tFALSE\t/\tFALSE\t0\tauth\tSECRET-42',
    ].join('\n'), 'utf8');

    const result = await tool.execute({ url: `${origin}/whoami`, cookies: 'cookies.txt' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data).toContain('SECRET-42');}

    // 对照：不带 cookies 的匿名请求看不到该值。
    const anon = await tool.execute({ url: `${origin}/whoami` }, ctx);
    expect(anon.ok).toBe(true);
    if (anon.ok) {expect(anon.data).toContain('NONE');}
  }, 60_000);

  it('defaultCookiesFile（config 全局默认）自动注入', async () => {
    const { tool, root } = await localTool({ defaultCookiesFile: 'cookies.txt' });
    await writeFile(join(root, 'cookies.txt'), `127.0.0.1\tFALSE\t/\tFALSE\t0\tsid\tAUTO-99`, 'utf8');
    const result = await tool.execute({ url: `${origin}/whoami` }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data).toContain('AUTO-99');}
  }, 60_000);

  it('显式指定的 cookies 文件缺失 → 报错（默认文件缺失则静默匿名）', async () => {
    const { tool } = await localTool();
    const result = await tool.execute({ url: `${origin}/whoami`, cookies: 'nope.txt' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('Cookies 文件不可读');}
  }, 60_000);
});
