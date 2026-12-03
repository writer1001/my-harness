/**
 * safe-fetch.ts —— 带 SSRF 逐跳校验的 fetch
 *
 * 解决的问题：fetch 的自动重定向（redirect:'follow'）会让"只校验原始 URL"的
 * SSRF 防护失效——站点可 302 跳到 127.0.0.1 等内网地址绕过检查（TOCTOU 之外
 * 的更直接通道）。此处改为手动跟随：每一跳都先验「绝对 URL + 协议白名单 + 公网地址」
 * 再发请求，重定向链上限 maxRedirects 跳。web-fetch 与 file-download 共用。
 */
import { isPrivateTarget } from '../../utils/private-ip.js';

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
  if (!URL.canParse(input)) {
    throw new FetchPolicyError('Invalid arguments: url must be an absolute URL');
  }
  let next = new URL(input);

  for (let hop = 0; ; hop += 1) {
    // 每一跳的三道校验：协议白名单 → 私有地址（含域名解析后判定）。
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new FetchPolicyError(`Invalid arguments: unsupported protocol "${next.protocol}"`);
    }
    if (!allowPrivate && await isPrivateTarget(next.hostname)) {
      throw new FetchPolicyError('Invalid arguments: requests to localhost or private networks are not allowed');
    }

    const response = await fetchImpl(next.toString(), { ...init, redirect: 'manual' });
    if (response.status < 300 || response.status >= 400) {
      return response;
    }
    const location = response.headers.get('location');
    if (location === null) {
      return response;
    }
    if (hop >= maxRedirects) {
      throw new FetchPolicyError(`Invalid arguments: redirect chain exceeds ${maxRedirects} hops`);
    }
    next = new URL(location, next);
  }
}