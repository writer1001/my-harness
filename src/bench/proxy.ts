import http from 'node:http';
import { readFileSync } from 'node:fs';
import { connect, isIP } from 'node:net';
import { checkServerIdentity, connect as connectTls } from 'node:tls';
import { aborted } from '../utils/abort.js';
import { diag } from '../utils/logger.js';
import { createProxyFetch, isTlsFailure } from '../implementations/llm/index.js';

const PROXY_KEYS = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY'] as const;
const PROBE_MS = 2_000;

/** 只检查代理端点自身的 TCP/TLS，不请求任何目标；站点 DNS/响应慢不能给代理定罪。 */
function probe(proxy: URL, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (aborted(signal)) {reject(new ProxyUnavailableError('工作预算耗尽')); return;}
    const host = proxy.hostname.replace(/^\[|\]$/g, '');
    const tls = proxy.protocol === 'https:';
    const options = { host, port: Number(proxy.port || (tls ? 443 : 80)) };
    const socket = tls ? connectTls({ ...options, ...(isIP(host) === 0 ? { servername: host } : { checkServerIdentity: (_host, cert) => checkServerIdentity(host, cert) }) }) : connect(options);
    const finish = (error?: ProxyUnavailableError): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      if (error === undefined) {resolve();} else {reject(error);}
    };
    const onAbort = (): void => {finish(new ProxyUnavailableError('工作预算耗尽'));};
    const timer = setTimeout(() => {finish(new ProxyUnavailableError(`连接或 TLS 握手超过 ${PROBE_MS / 1000} 秒`));}, PROBE_MS);
    socket.once(tls ? 'secureConnect' : 'connect', () => {finish();});
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(new ProxyUnavailableError(error.code ?? '连接失败'));
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export type BenchEgress = 'proxy' | 'direct' | 'none' | 'blocked';
/** 出口从哪里来：env = Runner 注入的环境变量，config = 我自己在 config.json 里配的。 */
export type BenchEgressSource = 'env' | 'config' | 'none';

export interface BenchEgressChoice {
  /** 工具与全局 fetch 的出口代理；省略表示工具直连。 */
  readonly proxy?: string;
  readonly egress: BenchEgress;
  readonly source: BenchEgressSource;
  /** 模型专用出口代理：Runner 注入代理时与工具出口分开，保证模型核验通路不被工具流量干扰。 */
  readonly llmProxy?: string;
  /** Runner 临时 CA 证书包 PEM：供模型专用代理 fetch 信任代理签发的证书。 */
  readonly llmCa?: string;
  /** Runner 注入的原始代理环境：模型专用代理 TLS 校验失败时退回该路径重试。 */
  readonly llmFallbackEnv?: Readonly<Record<string, string>>;
}

/** 模型专用 fetch 的兜底选项：专用代理 TLS 失败时改用默认 CA，再退回 Runner 环境代理。 */
export interface ResilientModelFetchOptions {
  readonly proxy: string;
  readonly ca?: string;
  readonly fallbackEnv?: Readonly<Record<string, string>>;
  /** 退回 Runner 环境代理后恢复工具出口的回调。 */
  readonly restore?: () => void;
  /** 测试注入：替换专用代理路径的 fetch。 */
  readonly primaryFetch?: typeof fetch;
  /** 测试注入：替换默认 CA 重试路径的 fetch。 */
  readonly defaultCaFetch?: typeof fetch;
  /** 测试注入：替换 Runner 环境代理路径的 fetch。 */
  readonly fallbackFetch?: typeof fetch;
}

/** 只看"会选中哪台代理、来自哪"的结果，无副作用。 */
export interface ProxySourceChoice {
  readonly proxy?: string;
  readonly source: BenchEgressSource;
  readonly inherited?: string;   // 进程环境变量里的代理（Runner 注入）
  readonly configured?: string;  // config.network.proxy（本机自配）
}

/** 出站代理预检失败：未发出任何目标请求，按配置决定降级或交失败结果。 */
export class ProxyUnavailableError extends Error {
  readonly code = 'PROXY_UNAVAILABLE';
  constructor(reason: string) {
    super(`PROXY_UNAVAILABLE：出站代理预检失败（${reason}），未发出目标请求。不要重试站点；请修复 Runner 可达的代理，或由操作者显式配置 network.proxyOnUnavailable="direct"。`);
    this.name = 'ProxyUnavailableError';
  }
}

/**
 * 出口来源判定：env 优先于 config，两者同串视为 config。
 * 抽成纯函数，能直接使用。顺序与"同串视为本机残留"的例外只此一处。
 * env 与config 相同判 config，因为目前为了兼容 bench，env 待遇是不预检、不绕开、不重写。
 */
export function selectProxySource(configured: string | undefined): ProxySourceChoice {
  const inherited = PROXY_KEYS.map((key) => process.env[key]?.trim()).find(Boolean);
  const selected = inherited ?? configured;
  if (selected === undefined) {return { source: 'none' };}
  const source: BenchEgressSource = inherited !== undefined && inherited !== configured ? 'env' : 'config';
  return {
    proxy: selected, source,
    ...(inherited !== undefined ? { inherited } : {}),
    ...(configured !== undefined ? { configured } : {}),
  };
}

/** 把全局 fetch 出口安装为工具代理（undefined 表示直连）。 */
export function installToolProxy(proxy: string | undefined): void {
  const install = http.setGlobalProxyFromEnv;
  if (install === undefined) {return;}
  if (proxy !== undefined) {
    for (const key of PROXY_KEYS) {process.env[key] = proxy;}
    process.env.NO_PROXY = 'localhost,127.0.0.1,::1';
    process.env.no_proxy = process.env.NO_PROXY;
    process.env.NODE_USE_ENV_PROXY = '1';
    install(process.env);
    return;
  }
  const unused = 'http://127.0.0.1:9';
  install({ HTTP_PROXY: unused, HTTPS_PROXY: unused, NO_PROXY: '*' });
  for (const key of PROXY_KEYS) {delete process.env[key];}
  delete process.env.NODE_USE_ENV_PROXY;
}

/** 读取 Runner 注入的临时 CA 证书包 PEM；路径缺失或不可读时省略，交由系统默认根证书处理。 */
function readCaBundle(): string | undefined {
  const file = process.env.NODE_EXTRA_CA_CERTS ?? process.env.SSL_CERT_FILE;
  if (file === undefined || file.trim() === '') {return undefined;}
  try {return readFileSync(file, 'utf8');} catch {return undefined;}
}

/** 取错误链上最具体的 TLS 原因文案，用于诊断；不含凭据。 */
function tlsReason(error: unknown): string {
  let current: unknown = error;
  let reason = 'TLS 校验失败';
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    const detail = current as { readonly code?: unknown; readonly message?: unknown; readonly cause?: unknown };
    if (typeof detail.code === 'string' && detail.code !== '') {reason = detail.code;}
    else if (typeof detail.message === 'string' && detail.message !== '') {reason = detail.message.slice(0, 120);}
    current = detail.cause;
  }
  return reason;
}

/**
 * 模型专用 fetch 的兜底包装：所有路径都只经显式指向 Runner 代理的 ProxyAgent。
 * 证书信任校验失败时，在显式 CA 与默认 CA 两个专用代理之间退避重试；传输层断连由外层
 * 常规重试处理。绝不退回全局 fetch，以免因 NODE_USE_ENV_PROXY 或 NO_PROXY 把请求送往
 * 工具代理或直连——平台只认 Runner 临时代理，一次直连就可能判整题链路失败。
 */
export function createResilientModelFetch(options: ResilientModelFetchOptions): typeof fetch {
  const primary = options.primaryFetch ?? createProxyFetch({
    proxy: options.proxy, ...(options.ca !== undefined ? { ca: options.ca } : {}),
  });
  const defaultCa = options.defaultCaFetch ?? createProxyFetch({ proxy: options.proxy });
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let lastTlsError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const fetcher = attempt === 0 ? primary : defaultCa;
      try {
        return await fetcher(input, init);
      } catch (error: unknown) {
        if (!isTlsFailure(error)) {throw error;}
        lastTlsError = error;
        diag('bench', `模型专用代理证书校验失败，经同一 Runner 代理换 CA 重试（第 ${attempt + 1} 次，${tlsReason(error)}）`);
        await new Promise((resolve) => {setTimeout(resolve, 300 * (attempt + 1));});
      }
    }
    throw lastTlsError;
  };
}

/** 检查当前 Node 能否装配运行时代理。 */
export function runtimeProxySupported(): boolean {
  return typeof http.setGlobalProxyFromEnv === 'function';
}

/**
 * 只判定"代理端点通不通"。`dsh doctor` 用同一口径回答代理是否可用，而不用安装全局 dispatcher。
 * 探测只检查端点本身，时间上限由 PROBE_MS 决定，不为目标站的问题归因于代理。
 */
export async function probeProxyEndpoint(raw: string, signal: AbortSignal): Promise<void> {
  if (!URL.canParse(raw)) {throw new ProxyUnavailableError('代理地址无效');}
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {throw new ProxyUnavailableError('代理协议不是 HTTP(S)');}
  await probe(url, signal);
}

/** 日志用的代理身份：只留协议与主机端口。代理地址可以是带认证的，哪怕它是代理的凭据，写出来就是泄露。 */
export function proxyLabel(raw: string): string {
  if (!URL.canParse(raw)) {return '<无效地址>';}
  const url = new URL(raw);
  return `${url.protocol}//${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
}

/**
 * 一题只选一次出口；在运行时装配前同步 Node、浏览器/下载器配置与子进程环境。
 *
 * **环境里的代理优先于配置里的**。Runner 注入的那台是平台唯一能核验的出口（文档："仅通过代理
 * 完成一次平台模型调用并返回合规输出后，才能通过启动预检；代理无法检查未经过它的直连"），
 * 本机配置的代理在评测机上通常不存在，故环境代理优先；评测机上只有本机配置代理时才按其策略降级。
 *
 * 因而两种来源的待遇不同：
 * - **env**：Runner 注入的代理专供模型调用——平台核验的是模型流量。工具抓取与浏览器走本机配置的
 *   代理（`configured`，未配置则直连），不共用 Runner 代理：核验代理只保证模型端点可达，把网页
 *   抓取也压上去会让工具拿到 502 或超时。模型侧经返回的 `llmProxy` 显式走 Runner 代理，因此同样
 *   不预检、不绕开平台核验。全局 dispatcher 安装为工具代理，供所有用默认 fetch 的工具使用。
 * - **config**（只有我本机会走到）：仍按 policy 分流，预检失败可降级直连——
 *   代价是我自己的出口 IP 暴露，不涉及平台核验。bypass 名单也只放自有端点，
 *   **平台主机永不列入**（那等于亲手把该走代理的调用改成直连）。
 */
export async function selectBenchProxy(
  configured: string | undefined, policy: 'fail' | 'direct', bypassHosts: readonly string[], signal: AbortSignal,
): Promise<BenchEgressChoice> {
  // 来源判定与 dsh doctor 共用 selectProxySource：env 优先，与本机配置同串时按 config 处理
  const { proxy: selected, source } = selectProxySource(configured);
  if (selected === undefined || source === 'none') {return { egress: 'none', source: 'none' };}
  const install = runtimeProxySupported() ? http.setGlobalProxyFromEnv : undefined;

  if (source === 'env') {
    if (install === undefined) {throw new ProxyUnavailableError('当前 Node 不支持运行时代理配置，请升级 Node（平台的预检要求模型调用经过它的代理）');}
    const toolProxy = configured;
    const fallbackEnv: Record<string, string> = {
      HTTP_PROXY: selected, HTTPS_PROXY: selected, http_proxy: selected, https_proxy: selected,
      ...(process.env.NO_PROXY !== undefined ? { NO_PROXY: process.env.NO_PROXY } : {}),
      ...(process.env.no_proxy !== undefined ? { no_proxy: process.env.no_proxy } : {}),
      ...(process.env.NODE_EXTRA_CA_CERTS !== undefined ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}),
      ...(process.env.SSL_CERT_FILE !== undefined ? { SSL_CERT_FILE: process.env.SSL_CERT_FILE } : {}),
    };
    installToolProxy(toolProxy);
    const llmCa = readCaBundle();
    diag('bench', `出口分离：模型经 Runner 注入代理 ${proxyLabel(selected)}（平台核验通路，不预检不绕开），`
      + `工具与浏览器经${toolProxy !== undefined ? `本地配置代理 ${proxyLabel(toolProxy)}` : '直连'}`);
    return {
      ...(toolProxy !== undefined ? { proxy: toolProxy } : {}),
      egress: toolProxy !== undefined ? 'proxy' : 'direct', source,
      llmProxy: selected, ...(llmCa !== undefined ? { llmCa } : {}), llmFallbackEnv: fallbackEnv,
    };
  }

  // API 缺失本身也是一种"预检不可用"：放进 try 才有机会走 policy='direct' 的兜底。
  try {
    if (install === undefined) {throw new ProxyUnavailableError('当前 Node 不支持运行时代理配置，请升级 Node');}
    await probeProxyEndpoint(selected, signal);
  } catch (error: unknown) {
    if (policy !== 'direct' || !(error instanceof ProxyUnavailableError) || aborted(signal)) {throw error;}
    // 显式替换 dispatcher，防止 NODE_OPTIONS 等在启动时已安装了旧的全局代理。
    // 旧 Node 没有该 API，也就从未装上旧 dispatcher：删掉代理环境变量即等价于直连。
    if (install !== undefined) {
      const unused = 'http://127.0.0.1:9'; // NO_PROXY=*，此地址只用于安装一个全直连 dispatcher。
      install({ HTTP_PROXY: unused, HTTPS_PROXY: unused, NO_PROXY: '*' });
    }
    for (const key of PROXY_KEYS) {delete process.env[key];}
    delete process.env.NODE_USE_ENV_PROXY;
    // 错误文案保留具体原因，区分连接失败、超时与证书错误。
    diag('bench', `${error.code}：本地配置的代理 ${proxyLabel(selected)} 预检失败（${error.message.replace(/^PROXY_UNAVAILABLE：[^（]*（/, '').replace(/）。*$/, '')}），已绕过代理直连；本次出口为真实 IP。`
      + '（注意：平台启动预检要求模型调用经过它的代理，自行绕开会让预检看不到这次调用）');
    return { egress: 'direct', source };
  }
  // bypass 不走代理的名单
  const bypass = [process.env.no_proxy || process.env.NO_PROXY, 'localhost', '127.0.0.1', '::1', ...bypassHosts].filter(Boolean).join(',');
  for (const key of PROXY_KEYS) {process.env[key] = selected;}
  process.env.NO_PROXY = bypass;
  process.env.no_proxy = bypass;
  process.env.NODE_USE_ENV_PROXY = '1';
  install?.(process.env); // 走到这里 install 必已可用（否则 try 内已按 policy 降级或抛错）
  return { proxy: selected, egress: 'proxy', source };
}
