/**
 * safe-fetch.ts —— 带逐跳 SSRF 校验的 fetch
 *
 * 把重定向交给 fetch 自动跟，"只校原始 URL"的防护就形同虚设：任意站点可以一个 302
 * 把自己弹到内网地址。所以这里改为手动接管重定向链：每一跳都先验绝对 URL、协议白名单与
 * 公网地址再发包，跳数有上限。web-fetch、file-download、site-crawl 与 robots 探测共用。
 */
import { isPrivateTarget } from './private-ip.js';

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

/** 安全策略拒绝（协议、私有地址、重定向环）；与网络错误区分，回喂模型时原样呈现。 */
export class FetchPolicyError extends Error {}

/**
 * 发请求并手动跟随重定向，每一跳都过 SSRF 校验。
 * allowPrivate 仅供集成测试本地服务器；对外装配不开放。
 * 3xx 无 Location 时原样返回（由调用方按状态码处理）。
 */
export async function safeFetch(
  input: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
  maxRedirects = 5,
  allowPrivate = false,
): Promise<Response> {
  if (!URL.canParse(input)) {throw new FetchPolicyError('Invalid arguments: url must be an absolute URL');}

  let next = new URL(input);
  for (let hop = 0; ; hop += 1) {
    // 每一跳的三道校验：协议白名单 → 私有地址（含域名解析后判定）。
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {throw new FetchPolicyError(`Invalid arguments: unsupported protocol "${next.protocol}"`);}
    if (!allowPrivate && await isPrivateTarget(next.hostname)) {throw new FetchPolicyError('Invalid arguments: requests to localhost or private networks are not allowed');}
    const response = await fetchImpl(next.toString(), { ...init, redirect: 'manual' });
    if (response.status < 300 || response.status >= 400) {return response;}

    const location = response.headers.get('location');
    if (location === null) {return response;}
    if (hop >= maxRedirects) {throw new FetchPolicyError(`Invalid arguments: redirect chain exceeds ${maxRedirects} hops`);}
    next = new URL(location, next);
  }
}
