/**
 * browser-launch.ts —— 无头浏览器的共用启动与逐请求准入策略
 *
 * 为什么抽出来：渲染工具与平台适配器的浏览器通道需要完全相同的两件事——同样的 Chromium
 * 启动参数（真无头模式、root 下关沙箱、代理），以及同样的"这个子请求准不准发"判定。
 * 两处各写一份的话，SSRF 拦截规则会在两份拷贝之间悄悄分叉，而这类分叉只在真站点上暴露。
 * 决策做成纯函数：资源类型、协议、内网三段判断的结果都能离线测。
 */
import type { BrowserContextOptions, LaunchOptions } from 'playwright';
import { DESKTOP_CHROME_UA } from '../../fetcher/fetcher.js';

/** 文本/源码模式屏蔽的静态资源：取正文不需要，砍掉可提速省流量。截图模式只挡媒体。 */
export const BLOCKED_FOR_TEXT: ReadonlySet<string> = new Set(['image', 'media', 'font']);
export const BLOCKED_FOR_SHOT: ReadonlySet<string> = new Set(['media']);

/**
 * 判断代理 URL 是否带认证凭据。Chromium 不接受带凭据的代理地址，传给它会令导航失败。
 */
export function proxyHasCredentials(proxy: string): boolean {
  try {
    const url = new URL(proxy);
    return url.username !== '' || url.password !== '';
  } catch {return false;}
}

/** 直连时要从子进程环境里清掉的代理键：Linux 上 Chromium 会读环境代理，留着等于换个入口再摔一次。 */
const PROXY_ENV_KEYS: readonly string[] = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
];

/**
 * 启动参数。channel:'chromium' 用完整 Chromium 的新无头模式（比 headless-shell 渲染保真）；
 * root（WSL/容器）下沙箱不可用，必须关掉否则起不来。
 *
 * 代理处置分两档：不带凭据的原样递给 Chromium；带凭据的**不递**（Chromium 无法认证，
 * 递了会导致导航失败），并清除子进程环境中的代理变量强制直连。平台核验只覆盖模型调用，
 * 工具的直连不影响核验结果。
 */
export function browserLaunchOptions(proxy?: string): LaunchOptions {
  const credentialed = proxy !== undefined && proxyHasCredentials(proxy);
  return {
    headless: true,
    channel: 'chromium',
    chromiumSandbox: process.getuid?.() !== 0,
    // 反自动化检测：无头 Chromium 默认带 CDP/自动化特征，部分站（如抖音）据此对未登录访客
    // 只下发空壳页。AutomationControlled 去掉 navigator.webdriver 的自动化标记；
    // 其余两项压制无头环境下常见的字体/共享内存指纹异常。仅降低"一眼是机器人"的误判，
    // 不伪装登录身份（那是 cookies 注入的职责）。
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage',
      '--no-first-run',
    ],
    ...(proxy !== undefined && !credentialed ? { proxy: { server: proxy } } : {}),
    ...(credentialed
      ? { env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !PROXY_ENV_KEYS.includes(key))) }
      : {}),
  };
}

/** 上下文参数：桌面视口与真实 UA（默认 UA 含 HeadlessChrome，会被部分站点降级）。 */
export function browserContextOptions(): BrowserContextOptions {
  return { userAgent: DESKTOP_CHROME_UA, viewport: { width: 1_280, height: 800 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' };
}

/**
 * 在页面脚本执行前注入的反自动化指纹补丁：把无头环境暴露的几处自动化特征抹平。
 * 只改“一眼能看出是脚本”的字段（webdriver / 插件 / 语言 / WebGL 厂商），不碰任何
 * 站点自有状态；它不冒充登录身份，登录态仍由 cookies 注入。
 */
export async function applyStealthPatches(context: import('playwright').BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'] });
    Object.defineProperty(navigator, 'plugins', { get: () => [
      { name: 'PDF Viewer' }, { name: 'Chrome PDF Viewer' }, { name: 'Chromium PDF Viewer' },
    ] });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
    // window.chrome 在真实 Chrome 中存在；无头环境缺失也是常见检测点。
    const w = window as unknown as { chrome?: unknown };
    if (w.chrome === undefined) {w.chrome = { runtime: {} };}
    // WebGL 厂商/渲染器字符串：软件渲染（SwiftShader）会暴露无头，改成常见硬件值。
    const gl = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (p: number) {
      if (p === 37445) {return 'Intel Inc.';}
      if (p === 37446) {return 'Intel Iris OpenGL Engine';}
      return gl.call(this, p);
    };
  });
}

export interface RoutePolicy {
  readonly blockedTypes: ReadonlySet<string>;
  readonly allowPrivate: boolean;
  /** 主机是否内网：由调用方提供（渲染工具带跨调用缓存，逐请求判定不该每次重新解析）。 */
  readonly isPrivateHost: (hostname: string) => Promise<boolean>;
}

/**
 * 一个子请求准不准放行。页面里的脚本能自己发请求，所以浏览器侧的 SSRF 面比 fetch 更大：
 * 协议、内网、资源类型三关都在这一处。任何异常一律拒——宁可挡错也不放行一个解析不了的 URL。
 */
export async function decideRoute(requestUrl: string, resourceType: string, policy: RoutePolicy): Promise<'continue' | 'abort'> {
  try {
    if (policy.blockedTypes.has(resourceType)) {return 'abort';}
    const parsed = new URL(requestUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {return 'abort';}
    if (!policy.allowPrivate && await policy.isPrivateHost(parsed.hostname)) {return 'abort';}
    return 'continue';
  } catch {return 'abort';}
}
