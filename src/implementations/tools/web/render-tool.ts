/**
 * render-tool.ts —— 用无头浏览器渲染动态页
 *
 * 单页应用里服务器只回一个空壳，正文要等浏览器执行脚本后才挂上，普通抓取拿不到，
 * 这个工具就是为此兜底。它与 web-fetch 的分工是一条固定次序：先普通抓取，只有拿回
 * 空壳才升级到浏览器——走浏览器这条路慢一个数量级，所以它永远是后备而不是默认。
 *
 * 每次调用现起现关浏览器，实例不在调用之间留任何状态，这样既不会把上一会话的登录态
 * 泄漏到下一会话，也不会留下僵尸进程；代价是每次多担一点冷启动延迟。安全上逐请求把关：
 * 页面自己发起的子请求也在拦截范围内，内网地址在每一跳都被拒。是否遵守站点规则仍由
 * 用户配置决定，与 web-fetch 同源；浏览器只跑单页，不做爬取间隔节流。
 *
 * 输出有三种形态：提取后的正文、原始 HTML、整页截图存证。正文与 HTML 模式屏蔽图片和
 * 字体以省时间。页面主体嵌在子框架里时可指定元素钻进去取内容；登录态可注入用户自备的
 * cookies 文件，配置里也能设一个全局默认。
 */
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { Browser, Frame, Page } from 'playwright';
import { z } from 'zod';
import type { JSONSchema, RobotsPolicyMode, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { isPrivateTarget } from '../support/private-ip.js';
import {
  BLOCKED_FOR_SHOT, BLOCKED_FOR_TEXT, browserContextOptions, browserLaunchOptions, decideRoute, proxyHasCredentials,
} from '../support/browser-launch.js';
import { diag } from '../../../utils/logger.js';
import { DESKTOP_CHROME_UA } from '../../fetcher/fetcher.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { parseNetscapeCookies } from '../../../utils/cookies.js';
import { projectRoot } from '../../../utils/project-root.js';
import { extractReadableText } from './fetch-tool.js';
import { resolveWithin, safeRelativeFilename, withinRoot } from '../support/path-safety.js';
import { parseToolArgs } from '../support/tool-args.js';
import { truncateText } from '../../../utils/truncate.js';
import { AGENT_UA, RobotsCache } from '../support/robots.js';
import { planOutputPath, sanitizeJob } from '../support/output-layout.js';
import { appendManifest } from '../support/manifest.js';

export const renderParameters = z.object({
  url: z.string().describe('待渲染的绝对 http(s) 页面 URL'),
  mode: z.enum(['text', 'html', 'screenshot']).default('text')
    .describe('text=渲染后正文（默认，省 token）；html=渲染后完整源码；screenshot=整页截图存盘'),
  wait_selector: z.string().optional()
    .describe('等该 CSS 选择器出现（SPA 内容挂载点，如 ".list-item"）；超时则返回当前已渲染内容'),
  frame_selector: z.string().optional()
    .describe('钻取主体在内嵌 iframe 时的宿主选择器（如 "#g_iframe"）；text/html 模式取该框架内容'),
  extra_wait_ms: z.number().int().min(0).max(15_000).default(0).optional()
    .describe('页面稳定后的附加等待，处理延迟挂载内容，默认 0'),
  timeout_ms: z.number().int().min(5_000).max(120_000).default(30_000).optional()
    .describe('整次渲染预算（毫秒），默认 30000'),
  max_chars: z.number().int().min(0).max(200_000).default(50_000).optional()
    .describe('text/html 模式的最大返回字符数，默认 50000'),
  filename: safeRelativeFilename('截图保存路径（相对项目根，须 .png），如 "output/shots/home.png"')
    .refine((name) => name.toLowerCase().endsWith('.png'), 'screenshot filename must end with .png')
    .optional(),
  cookies: safeRelativeFilename('Netscape 格式 cookies.txt 的相对路径（登录态注入，如 "input/cookies.txt"）')
    .optional(),
  job: z.string().min(1).optional()
    .describe('批量任务名：截图等产物聚到 output/jobs/<任务>/images/，与零散产物分开'),
});

export type RenderToolArgs = z.infer<typeof renderParameters>;

export interface RenderToolOptions {
  readonly root?: string;        // 截图/cookies 落盘根，默认项目根
  readonly allowPrivate?: boolean; // 放行私有地址（仅测试本地服务器/内网演示用）
  readonly robotsDefault: RobotsPolicyMode; // 礼貌策略（装配层由 config crawl.robots 注入）
  readonly defaultCookiesFile?: string;      // config crawl.cookiesPath：参数缺省时的登录态文件
  readonly proxy?: string;                   // config network.proxy：Chromium 在 Linux 上会读代理环境变量，但绕开启动器直接跑产物时读不到，所以仍显式递；带凭据时 browser-launch 改直连（Chromium 不支持代理认证）
  readonly viaProxy: boolean;               // 装配层按代理解析注入：为真时 SSRF 只按字面量判（见 private-ip）
}

/**
 * 无头浏览器渲染工具：面向**模型**取动态页的正文、源码或截图。
 * UA、启动参数与静态资源拦截清单均在 browser-launch / fetcher——适配器的原始标记需求走
 * fetcher 的重通道，两边共用同一套策略，免得两处分叉。
 */
export class RenderTool implements Tool {
  readonly name = 'web-render';
  // 纯只读：同轮相邻调用可并行执行（AgentLoop 按本声明分组，结果按调用序写回）。
  readonly concurrency = 'parallel' as const;
  readonly description =
    '用无头浏览器渲染动态页（SPA/内容靠 JS 加载的页面）后取正文/源码/截图。'
    + '普通页面请优先 web-fetch（更快）；web-fetch 拿到空壳时再用本工具。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(renderParameters);
  /** Tool 契约截止：参数 timeout_ms 上限之上再留渲染/截图余量；取消另走 abort→close。 */
  readonly timeoutMs = 300_000;

  private readonly root: string;
  private readonly allowPrivate: boolean;
  private readonly robotsDefault: RobotsPolicyMode;
  private readonly defaultCookiesFile: string | undefined;
  private readonly proxy: string | undefined;
  private readonly viaProxy: boolean;
  private readonly robots: RobotsCache;
  /** hostname → 是否私有 的跨调用缓存：route 拦截逐请求触发，每次都 DNS 解析太慢。 */
  private readonly privateCache = new Map<string, Promise<boolean>>();

  constructor(options: RenderToolOptions) {
    this.root = resolve(options.root ?? projectRoot());
    this.allowPrivate = options.allowPrivate ?? false;
    this.robotsDefault = options.robotsDefault;
    this.defaultCookiesFile = options.defaultCookiesFile;
    this.proxy = options.proxy;
    this.viaProxy = options.viaProxy;
    this.robots = new RobotsCache({ allowPrivate: this.allowPrivate, viaProxy: this.viaProxy });
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(renderParameters, args);
    if (!parsed.ok) {return parsed;}
    const { url, mode, wait_selector, frame_selector, extra_wait_ms = 0, timeout_ms = 30_000, max_chars = 50_000, filename, cookies, job } = parsed.data;

    if (!URL.canParse(url)) {
      return { ok: false, error: 'Invalid arguments: url must be an absolute URL' };
    }
    const initial = new URL(url);
    if (initial.protocol !== 'http:' && initial.protocol !== 'https:') {
      return { ok: false, error: `Invalid arguments: unsupported protocol "${initial.protocol}"` };
    }
    if (!this.allowPrivate && await this.isPrivate(initial.hostname)) {
      return { ok: false, error: 'Invalid arguments: requests to localhost or private networks are not allowed' };
    }

    // robots 检查先于渲染：是否遵守由用户配置决定，模型不可翻转。
    if (this.robotsDefault === 'respect') {
      const policy = await this.robots.policy(initial.origin);
      if (!policy.allowed(initial.pathname + initial.search)) {
        return { ok: false, error: `被 robots.txt 拒绝渲染：${url}（如需登录态内容，调整 config crawl.robots）` };
      }
    }

    // 登录态：显式参数 > config 默认；显式参数指定的文件缺失即报错，默认文件缺失则静默跳过。
    let cookieText: string | undefined;
    const cookieFile = cookies ?? this.defaultCookiesFile;
    if (cookieFile !== undefined) {
      const cookiePath = resolveWithin(this.root, cookieFile);
      if (cookiePath === undefined) {
        return { ok: false, error: `Invalid arguments: cookies 路径 "${cookieFile}" 越出了项目根目录` };
      }
      try {
        cookieText = await readFile(cookiePath, 'utf8');
      } catch (error: unknown) {
        if (cookies !== undefined) {
          const reason = error instanceof Error ? error.message : String(error);
          return { ok: false, error: `Cookies 文件不可读：${cookieFile}（${reason}）` };
        }
        cookieText = undefined; // 默认文件不存在：匿名访问即可
      }
    }

    let shotPath: string | undefined;
    if (mode === 'screenshot') {
      // 未显式命名时按布局规则归位（output[/jobs/<job>]/images/<host>-<时间>.png）。
      const rel = filename ?? planOutputPath({
        filename: defaultShotName(url), contentType: 'image/png', ...(job !== undefined ? { job } : {}),
      });
      const loc = withinRoot(this.root, rel);
      if (!loc.ok) {return loc;}
      shotPath = loc.target;
    }

    const deadline = Date.now() + timeout_ms;
    const remaining = (): number => Math.max(1_000, deadline - Date.now());

    let browser: Browser | undefined;
    // 取消硬拆：浏览器是重资源子进程，不等它自己退——abort 即 close，在途动作随即报错收场。
    const onAbort = (): void => { void browser?.close().catch(() => {}); };
    context.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // 启动参数与真浏览器保持一致（新无头模式、root 下关沙箱、代理走启动参数）。
      // 带凭据的代理 Chromium 走不了（每次导航都 ERR_INVALID_AUTH_CREDENTIALS），
      // browserLaunchOptions 已改直连并清掉子进程代理环境——留一行诊断让复盘看得见，
      // 而不是"代理静默失效"。
      if (this.proxy !== undefined && proxyHasCredentials(this.proxy)) {
        diag('render', '配置的代理带认证凭据，Chromium 不支持代理认证：本次渲染直连（平台核验只覆盖模型调用，不影响判分）');
      }
      browser = await chromium.launch(browserLaunchOptions(this.proxy));
      const browserCtx = await browser.newContext(browserContextOptions());
      browserCtx.setDefaultTimeout(timeout_ms);

      if (cookieText !== undefined) {
        const parsedCookies = parseNetscapeCookies(cookieText);
        if (parsedCookies.length > 0) {
          await browserCtx.addCookies(parsedCookies.map((c) => ({
            name: c.name, value: c.value, domain: c.domain, path: c.path,
            secure: c.secure, httpOnly: c.httpOnly, expires: c.expires,
          })));
        }
      }

      const page = await browserCtx.newPage();
      const blocked = mode === 'screenshot' ? BLOCKED_FOR_SHOT : BLOCKED_FOR_TEXT;

      // 每个网络请求都过一遍共用策略：资源类型、协议白名单、私有地址。
      await page.route('**/*', (route) => {
        void (async () => {
          const request = route.request();
          const decision = await decideRoute(request.url(), request.resourceType(), {
            blockedTypes: blocked,
            allowPrivate: this.allowPrivate,
            isPrivateHost: (host) => this.isPrivate(host),
          });
          if (decision === 'abort') {await route.abort().catch(() => {});}
          else {await route.continue().catch(() => {});}
        })();
      });

      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: remaining() });
      // SPA 常在水合后继续拉数据：等一小段网络静默，拿不到也不视为失败。
      await page.waitForLoadState('networkidle', { timeout: Math.min(8_000, remaining()) }).catch(() => {});

      let selectorNote = '';
      if (wait_selector !== undefined) {
        const found = await page.waitForSelector(wait_selector, { timeout: remaining() }).catch(() => null);
        if (found === null) {
          selectorNote = `\n（等待选择器 "${wait_selector}" 超时，以下为当前已渲染内容）`;
        }
      }
      if (extra_wait_ms > 0) {await page.waitForTimeout(extra_wait_ms);}

      // 钻取 iframe：主体内容在子框架时（老派内嵌架构），后续 text/html 取自该框架。
      let scope: Page | Frame = page;
      if (frame_selector !== undefined && mode !== 'screenshot') {
        const host = await page.waitForSelector(frame_selector, { timeout: remaining() }).catch(() => null);
        if (host === null) {
          return { ok: false, error: `Render Error: 找不到 iframe 宿主 "${frame_selector}"（超时）` };
        }
        const frame = await host.contentFrame();
        if (frame === null) {
          return { ok: false, error: `Render Error: "${frame_selector}" 不是可访问的 iframe` };
        }
        await frame.waitForLoadState('domcontentloaded').catch(() => {});
        scope = frame;
      }

      const status = response?.status() ?? '?';
      const finalUrl = page.url();
      const header = `[web-render/${mode}] HTTP ${status} · ${finalUrl}`;

      if (mode === 'screenshot' && shotPath !== undefined) {
        await mkdir(dirname(shotPath), { recursive: true });
        await page.screenshot({ path: shotPath, fullPage: true });
        const rel = shotPath.slice(this.root.length + 1);
        const bytes = (await stat(shotPath).catch(() => undefined))?.size ?? 0;
        await appendManifest(this.root, {
          at: new Date().toISOString(), via: 'web-render', url, path: rel, bytes,
          kind: 'images', contentType: 'image/png',
          ...(job !== undefined ? { job: sanitizeJob(job) } : {}),
          session: context.sessionId,
        });
        return { ok: true, data: `${header}\n已整页截图 → ${rel}（若需读图中文字或榜单，用 image-view 打开 ${rel}）` };
      }

      const html = await scope.content();
      const body = mode === 'text' ? extractReadableText(html) : html;
      // 可读性正文在脚本生成的列表页上常被洗成页脚；给出换通道指引，别让模型在默认模式反复抓。
      const shortText = mode === 'text' && body.trim().length < 200
        ? '\n（可读性正文很短：列表可能由脚本生成而被洗掉，请改用 mode=html 看 DOM，或 mode=screenshot 截图后用 image-view 看图）'
        : '';
      const truncated = truncateText(body, max_chars);
      return { ok: true, data: `${header}${selectorNote}${shortText}\n---\n${truncated}` };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.includes("Executable doesn't exist")) {
        return { ok: false, error: 'Render Error: Chromium 未安装。请在项目根运行 pnpm exec playwright install chromium' };
      }
      return { ok: false, error: `Render Error: ${reason.split('\n')[0] ?? reason}` };
    } finally {
      context.signal?.removeEventListener('abort', onAbort);
      await browser?.close().catch(() => {});
    }
  }

  private isPrivate(hostname: string): Promise<boolean> {
    const cached = this.privateCache.get(hostname);
    if (cached !== undefined) {return cached;}
    const fresh = isPrivateTarget(hostname, { viaProxy: this.viaProxy });
    this.privateCache.set(hostname, fresh);
    return fresh;
  }
}

/** 截图缺省名：主机名消毒 + 时间戳（目录归位交给 planOutputPath）。 */
function defaultShotName(url: string): string {
  let host = 'page';
  try {
    host = new URL(url).hostname.replace(/[^A-Za-z0-9._-]/g, '_');
  } catch {/* 前面已校验过 URL，兜底保持默认名 */}
  return `${host}-${Date.now()}.png`;
}
