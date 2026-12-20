/**
 * safe-fetch.ts —— 带逐跳 SSRF 校验的 fetch
 *
 * 把重定向交给 fetch 自动跟，"只校原始 URL"的防护就形同虚设：任意站点可以一个 302
 * 把自己弹到内网地址。所以这里改为手动接管重定向链：每一跳都先验绝对 URL、协议白名单与
 * 公网地址再发包，跳数有上限。web-fetch、file-download、site-crawl 与 robots 探测共用。
 *
 * 会话头（Cookie / Referer）也在这里逐跳合成——不能在调用方一次算完：重定向可能把请求送到
 * 另一个主机，旧域的 cookie 与 referer 跟着过去就是跨站泄露。逐跳重算使"只带该主机应得的头"
 * 成为结构性保证，而不是调用方的自觉。
 */
import { discardBody } from './safe-body.js';
import { isPrivateTarget } from './private-ip.js';
import type { SiteSession } from './site-session.js';

/** 重定向跳数的缺省上限：更长的链要么是环要么是攻击面，宁可拒绝也不继续跟。 */
export const DEFAULT_MAX_REDIRECTS = 5;

export interface SafeFetchOptions {
  readonly fetchImpl?: typeof fetch;
  readonly maxRedirects?: number;
  /** 仅供集成测试本地服务器；对外装配不开放。 */
  readonly allowPrivate?: boolean;
  /** 装配层注入：已知走代理时域名解析层判定跳过（见 private-ip）。 */
  readonly viaProxy: boolean;
  /** 站点浏览态：逐跳附加会话头、逐跳吃 Set-Cookie。省略则完全不加头。 */
  readonly session?: SiteSession;
}

/** 安全策略拒绝（协议不在白名单、目标是私有地址、重定向跳数超限）；与网络错误区分，回喂模型时原样呈现。 */
export class FetchPolicyError extends Error {}

/**
 * 单次请求的超时信号叠加外层取消：工具用它把自己的挂钟和运行级取消（循环注入的
 * signal）合成一个——fetch 同时响应两者。timeoutMs<=0 视为不限；两者皆无返回一个
 * 永不 abort 的占位信号（调用方免判空）。
 */
export function deadlineSignal(timeoutMs: number, outer?: AbortSignal): AbortSignal {
  const inner = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  if (inner !== undefined && outer !== undefined) {return AbortSignal.any([inner, outer]);}
  return inner ?? outer ?? new AbortController().signal;
}

/**
 * 发请求并手动跟随重定向，每一跳都过 SSRF 校验。
 * 3xx 无 Location 时原样返回（由调用方按状态码处理）。
 */
export async function safeFetch(
  input: string,
  init: RequestInit,
  options: SafeFetchOptions,
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const allowPrivate = options.allowPrivate ?? false;
  const viaProxy = options.viaProxy;
  const session = options.session;
  const baseHeaders = toPlainHeaders(init.headers);
  // 前置拦下相对/碎片串：不先判就直接 new URL 会抛技术语法的 TypeError，与策略拒绝混为一谈。
  if (!URL.canParse(input)) {throw new FetchPolicyError('Invalid arguments: url must be an absolute URL');}

  let next = new URL(input);
  for (let hop = 0; ; hop += 1) {
    // 每一跳的三道校验：协议白名单 → 私有地址（含域名解析后判定；走代理时只按字面量判）。
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {throw new FetchPolicyError(`Invalid arguments: unsupported protocol "${next.protocol}"`);}
    if (!allowPrivate && await isPrivateTarget(next.hostname, { viaProxy })) {throw new FetchPolicyError('Invalid arguments: requests to localhost or private networks are not allowed');}

    const url = next.toString();
    // 会话头逐跳重算并覆盖同名基础头：模型自传的 Cookie 不该盖过站点下发的游客态（反之亦然，
    // 但会话态更可信——它是这个站刚给的）。
    const headers = session === undefined
      ? baseHeaders
      : { ...baseHeaders, ...session.requestHeaders(url) };
    session?.markSent(url);
    const response = await fetchImpl(url, { ...init, headers, redirect: 'manual' });
    session?.observe(url, response);
    if (response.status < 300 || response.status >= 400) {return response;}

    const location = response.headers.get('location');
    if (location === null) {return response;}
    if (hop >= maxRedirects) {
      await discardBody(response); // 抛错不等于可以丢连接：这条响应同样是池里的占位
      throw new FetchPolicyError(`Invalid arguments: redirect chain exceeds ${maxRedirects} hops`);
    }
    // 要跟下一跳，这一跳的响应就不再需要了。逐跳跟随的重定向链在这里最多叠 5 条，
    // 不释放就是"本层立的纪律本层违反"——body 是被 stream 占住的连接。
    await discardBody(response);
    next = new URL(location, next);
  }
}

function toPlainHeaders(headers: RequestInit['headers']): Record<string, string> {
  if (headers === undefined || headers === null) {return {};}
  if (headers instanceof Headers) {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => {out[key] = value;});
    return out;
  }
  if (Array.isArray(headers)) {
    const out: Record<string, string> = {};
    for (const [key, value] of headers) {out[key] = String(value);}
    return out;
  }
  return { ...(headers as Record<string, string>) };
}
