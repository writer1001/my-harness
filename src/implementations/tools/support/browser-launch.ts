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
 * 代理 URL 是否带认证凭据（user:pass@host）。Chromium 不支持代理认证：带凭据的代理 URL
 * 递给它，每次导航都报 ERR_INVALID_AUTH_CREDENTIALS——实测评测形态下 Runner 注入的代理
 * 带凭据，web-render 三题三败全灭在这里。这种代理只能不递，改走直连。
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
 * 递了就是全导航失败），且把子进程环境里的代理键一并清掉强制直连——平台核验只覆盖
 * 模型调用，工具直连不影响判分，而渲染全灭影响的是每题的兜底通路。
 */
export function browserLaunchOptions(proxy?: string): LaunchOptions {
  const credentialed = proxy !== undefined && proxyHasCredentials(proxy);
  return {
    headless: true,
    channel: 'chromium',
    chromiumSandbox: process.getuid?.() !== 0,
    ...(proxy !== undefined && !credentialed ? { proxy: { server: proxy } } : {}),
    ...(credentialed
      ? { env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !PROXY_ENV_KEYS.includes(key))) }
      : {}),
  };
}

/** 上下文参数：桌面视口与真实 UA（默认 UA 含 HeadlessChrome，会被部分站点降级）。 */
export function browserContextOptions(): BrowserContextOptions {
  return { userAgent: DESKTOP_CHROME_UA, viewport: { width: 1_280, height: 800 } };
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
