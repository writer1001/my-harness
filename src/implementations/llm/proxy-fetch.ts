/**
 * proxy-fetch.ts —— 绑定到指定代理的 LLM fetch 实现
 *
 * 评测 Runner 注入的代理承担平台对模型流量的核验，但工具抓取若共用同一出口，
 * 非模型站点可能被代理拒绝或拖慢。把模型调用绑定到独立的 undici ProxyAgent 后，
 * 全局 fetch 仍可服务工具代理，模型则始终经指定代理进出（含代理认证与自建 CA）。
 */
import { rootCertificates } from 'node:tls';
import { ProxyAgent } from 'undici';

/** 代理 fetch 的构造参数。 */
export interface ProxyFetchOptions {
  /** 代理 URI，允许携带 user:pass 形式的代理认证信息。 */
  readonly proxy: string;
  /** 额外信任的根 CA 证书 PEM（例如 Runner 的临时 CA 包），会与系统根证书合并。 */
  readonly ca?: string;
}

/** fetch 选项之外的 undici 扩展字段：显式 dispatcher 只作用于这一次请求。 */
interface ProxyRequestInit extends RequestInit {
  readonly dispatcher: ProxyAgent;
}

/**
 * 判定一次取回失败是否源于 TLS **证书信任校验**失败（而非握手途中的网络断连）。
 * 只匹配证书类错误码与说明；ECONNRESET / disconnected / socket hang up 属于传输层抖动，
 * 由常规重试处理，不当作证书问题触发换路径兜底。
 */
export function isTlsFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    const detail = current as { readonly code?: unknown; readonly message?: unknown; readonly cause?: unknown };
    const code = typeof detail.code === 'string' ? detail.code : '';
    const message = typeof detail.message === 'string' ? detail.message : '';
    if (/SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|CERT_HAS_EXPIRED|CERTIFICATE_VERIFY_FAILED|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_DECRYPT_CERT_SIGNATURE/i.test(code)) {return true;}
    if (/unable to verify|self-signed certificate|certificate has expired|certificate verify failed|hostname.*IP address.*does not match/i.test(message)) {return true;}
    current = detail.cause;
  }
  return false;
}

/**
 * 构造一个所有请求都经指定代理发出的 fetch：显式传 dispatcher 给全局 fetch，
 * 不受全局 dispatcher 与 NO_PROXY 影响，因此模型调用不会被工具出口或旁路名单截走。
 */
export function createProxyFetch(options: ProxyFetchOptions): typeof fetch {
  const agent = new ProxyAgent({
    uri: options.proxy,
    // HTTP 源走绝对 URI 正向转发、HTTPS 源仍走 CONNECT 隧道；默认 true 会对 HTTP 也发 CONNECT。
    proxyTunnel: false,
    connectTimeout: 20_000,
    ...(options.ca !== undefined
      ? { requestTls: { ca: [...rootCertificates, options.ca].join('\n') } }
      : {}),
  });
  return ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    fetch(input, { ...init, dispatcher: agent } as ProxyRequestInit)) as typeof fetch;
}
