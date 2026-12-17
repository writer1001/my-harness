/**
 * net-error.ts —— 连接类网络错误的出口提示与代理判定
 *
 * 出站代理不可用时，连接层失败常只表现为 `fetch failed`，无法从字面判断与代理有关。
 * 本模块为这类错误补上代理提示，并提供统一的环境代理判定。
 *
 * 本模块只在"连接根本没建立起来"这类错误上补一句代理提示。服务端明确答复的错误
 * （401/429/500）一律不加——那些恰好说明路是通的，加提示就是把人往错的方向引。
 *
 * proxyActiveFromEnv 也住在这里：它是纯环境读取、无领域逻辑，而控制面（LLM 后端）与
 * 数据面（爬取工具）都要用。放在 implementations 下会让 utils 反向依赖实现层。
 */

/**
 * 环境里是否已配代理（与 Node 实际取信的那组变量同集）。
 * 用于：装配层判定 SSRF 是否退化、控制面判定失败是否该提示代理、启动器是否已生效。
 */
export function proxyActiveFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['ALL_PROXY', 'all_proxy', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']
    .some((key) => (env[key] ?? '').trim() !== '');
}

/** 从环境里取出生效的代理地址（只为写提示文案，不做协议判断）。 */
function proxyFromEnv(): string {
  const env = process.env;
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const value = (env[key] ?? '').trim();
    if (value !== '') {return value;}
  }
  return '';
}

/**
 * 可安全念出的代理身份：只留协议与主机端口，丢掉 user:pass 与路径。
 * 代理 URL 常带认证凭据，念进模型上下文就是泄密——所有提示文案一律走这里。
 */
export function proxyFromEnvSafe(): string {
  const raw = proxyFromEnv();
  if (!URL.canParse(raw)) {return '';}
  const url = new URL(raw);
  return `${url.protocol}//${url.host}`;
}

/**
 * 连接层失败的文本特征：既看 Node 的 errno（cause.code），也看 fetch 的笼统措辞。
 * 覆盖的典型现场：代理端口没人监听（ECONNREFUSED）、代理主机已不存在（ENOTFOUND/
 * EAI_AGAIN，WSL 网关 IP 会变）、连到一半被掐（ECONNRESET/socket hang up）。
 */
const CONNECTIVE = /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network timeout|Connect Timeout/i;

function flatMessage(error: unknown): string {
  if (!(error instanceof Error)) {return String(error);}
  const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause;
  return `${error.message} ${cause?.code ?? ''} ${cause?.message ?? ''}`;
}

/** 是否为连接类失败。主动取消与自身超时不算——那是我们自己要的结果，提示代理只会误导。 */
export function isConnectiveError(error: unknown): boolean {
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {return false;}
  return CONNECTIVE.test(flatMessage(error));
}

/**
 * 该不该为这次失败提一句代理，以及提什么。不需要提示时返回 undefined。
 * 调用方自己决定拼在错误信息里、回喂文本里，还是只写进诊断日志。
 */
export function proxyHint(error: unknown): string | undefined {
  if (!isConnectiveError(error)) {return undefined;}
  const proxy = proxyFromEnv();
  if (proxy === '') {return undefined;}
  return `已配出站代理 ${proxy}；若这个地址本可直连，请确认代理是否在运行，或把它列入 NO_PROXY`;
}

/**
 * 就地给连接类错误补强信息（控制面用它，让"全部后端失败"的最终异常自带原因）。
 * 幂等：同一条错误重复调用不会重复追加。
 */
export function annotateNetworkError<T>(error: T): T {
  if (!(error instanceof Error)) {return error;}
  const hint = proxyHint(error);
  if (hint !== undefined && !error.message.includes('出站代理')) {
    error.message = `${error.message}（${hint}）`;
  }
  return error;
}
