/**
 * browser-fetcher.ts —— 浏览器取回通道
 *
 * 给平台适配器用的那条重路：页面内容靠脚本生成时，HTTP 拿回来的只是个壳。与面向模型的
 * web-render 的分工是：render 产出给人读的正文/截图，本通道产出**原始标记**给适配器解析。
 * 启动参数与逐请求准入策略与 render 共用一份实现（见 browser-launch），因为两处一旦分叉，
 * 差别只会以"某个 SSRF 面在其中一条路上失守"的形式暴露。
 *
 * 浏览器每次现起现关，不跨调用复用：与 render 同纪律。一次委托可能横跨数十个 URL，
 * 长驻进程会把内存与僵尸进程风险留给整个会话，而秒级的启动代价在"重路"这个定位下可接受。
 */
import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import { isPrivateTarget } from '../tools/support/private-ip.js';
import { proxyActiveFromEnv } from '../../utils/net-error.js';
import {
  BLOCKED_FOR_TEXT, browserContextOptions, browserLaunchOptions, decideRoute,
} from '../tools/support/browser-launch.js';
import { DESKTOP_CHROME_UA, type FetchOptions, type FetchResult, type PageFetcher } from './fetcher.js';

export interface BrowserFetcherOptions {
  readonly allowPrivate?: boolean;
  readonly viaProxy?: boolean;
  readonly proxy?: string;
  /** 单次取回的挂钟，默认 45 秒（比 HTTP 通道宽：要等脚本执行与网络静默）。 */
  readonly timeoutMs?: number;
  /** 网络静默等待上限：SPA 水合后还会继续拉数据，拿不到不算失败。 */
  readonly quietMs?: number;
}

export class BrowserFetcher implements PageFetcher {
  readonly channel = 'browser' as const;

  private readonly allowPrivate: boolean;
  private readonly viaProxy: boolean;
  private readonly proxy: string | undefined;
  private readonly timeoutMs: number;
  private readonly quietMs: number;
  /** hostname → 是否内网 的跨调用缓存：route 逐请求触发，每次重新解析太慢。 */
  private readonly privateCache = new Map<string, Promise<boolean>>();

  constructor(options: BrowserFetcherOptions = {}) {
    this.allowPrivate = options.allowPrivate ?? false;
    this.proxy = options.proxy;
    this.viaProxy = options.viaProxy ?? (options.proxy !== undefined || proxyActiveFromEnv());
    this.timeoutMs = options.timeoutMs ?? 45_000;
    this.quietMs = options.quietMs ?? 8_000;
  }

  async fetch(url: string, options: FetchOptions = {}): Promise<FetchResult> {
    if (!URL.canParse(url)) {return { ok: false, error: 'Invalid arguments: url must be an absolute URL', channel: this.channel };}
    const budget = options.timeoutMs ?? this.timeoutMs;
    let browser: Browser | undefined;
    // 取消硬拆：abort 即关浏览器，不等它自己退——重资源在后台空转是最糟的取消语义。
    const onAbort = (): void => { void browser?.close().catch(() => {}); };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      browser = await chromium.launch(browserLaunchOptions(this.proxy));
      const context = await browser.newContext(browserContextOptions());
      context.setDefaultTimeout(budget);
      const page = await context.newPage();

      await page.route('**/*', (route) => {
        void (async () => {
          const decision = await decideRoute(route.request().url(), route.request().resourceType(), {
            blockedTypes: BLOCKED_FOR_TEXT,
            allowPrivate: this.allowPrivate,
            isPrivateHost: (host) => this.cachedPrivate(host),
          });
          if (decision === 'abort') {await route.abort().catch(() => {});}
          else {await route.continue().catch(() => {});}
        })();
      });

      const response = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: budget,
        ...(options.referer !== undefined || options.headers !== undefined
          ? { extraHTTPHeaders: { Referer: options.referer ?? url, ...options.headers } }
          : {}),
      });
      // 等一小段网络静默让脚本把内容填进来；超时无所谓，能拿到什么算什么。
      await page.waitForLoadState('networkidle', { timeout: Math.min(this.quietMs, budget) }).catch(() => {});

      const body = await page.content();
      return {
        ok: true,
        status: response?.status() ?? 0,
        finalUrl: page.url(),
        body,
        contentType: response?.headers()['content-type'] ?? 'text/html',
        channel: this.channel,
      };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Render Error: ${reason.split('\n')[0] ?? reason}`, channel: this.channel };
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      await browser?.close().catch(() => {});
    }
  }

  async close(): Promise<void> {/* 每次 fetch 自关，无常驻资源 */}

  private cachedPrivate(hostname: string): Promise<boolean> {
    const hit = this.privateCache.get(hostname);
    if (hit !== undefined) {return hit;}
    const fresh = isPrivateTarget(hostname, { viaProxy: this.viaProxy });
    this.privateCache.set(hostname, fresh);
    return fresh;
  }
}

/** 供适配器拼请求头：与 HTTP 通道用同一个 UA，避免两条通道的指纹不一致。 */
export const BROWSER_UA = DESKTOP_CHROME_UA;
