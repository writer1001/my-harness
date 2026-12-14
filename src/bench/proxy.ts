import http from 'node:http';
import { connect, isIP } from 'node:net';
import { checkServerIdentity, connect as connectTls } from 'node:tls';
import { aborted } from '../utils/abort.js';
import { diag } from '../utils/logger.js';

const PROXY_KEYS = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY'] as const;
const PROBE_MS = 2_000;

export class ProxyUnavailableError extends Error {
  readonly code = 'PROXY_UNAVAILABLE';
  constructor(reason: string) {
    super(`PROXY_UNAVAILABLE：出站代理预检失败（${reason}），未发出目标请求。不要重试站点；请修复 Runner 可达的代理，或由操作者显式配置 network.proxyOnUnavailable="direct"。`);
    this.name = 'ProxyUnavailableError';
  }
}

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
    const timer = setTimeout(() => {finish(new ProxyUnavailableError('连接或 TLS 握手超过 2 秒'));}, PROBE_MS);
    socket.once(tls ? 'secureConnect' : 'connect', () => {finish();});
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(new ProxyUnavailableError(error.code ?? '连接失败'));
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export type BenchEgress = 'proxy' | 'direct' | 'none' | 'blocked';

/**
 * 只判定"代理端点通不通"，不改动本进程任何环境。
 *
 * 从 selectBenchProxy 里抽出来是为了复用而不是重写：`dsh doctor` 要回答"我的代理到底在不在"，
 * 而它不该顺带把全局 dispatcher 装了——诊断命令必须是只读的。探测口径（只看端点、
 * 2 秒上限、不给目标站定罪）因此两处完全相同。
 */
export async function probeProxyEndpoint(raw: string, signal: AbortSignal): Promise<void> {
  if (!URL.canParse(raw)) {throw new ProxyUnavailableError('代理地址无效');}
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {throw new ProxyUnavailableError('代理协议不是 HTTP(S)');}
  await probe(url, signal);
}

/** 一题只选一次出口；在运行时装配前同步 Node、浏览器/下载器配置与子进程环境。 */
export async function selectBenchProxy(
  configured: string | undefined, policy: 'fail' | 'direct', hosts: readonly string[], signal: AbortSignal,
): Promise<{ readonly proxy?: string; readonly egress: BenchEgress }> {
  const selected = configured ?? PROXY_KEYS.map((key) => process.env[key]?.trim()).find(Boolean);
  if (selected === undefined) {return { egress: 'none' };}
  // API 缺失本身也是一种"预检不可用"：放进 try 才有机会走 policy='direct' 的兜底。
  // 否则先在 try 外抛错，等于无视"显式允许直连"的配置，在旧 Node 上误伤 fail-closed。
  const install = typeof http.setGlobalProxyFromEnv === 'function' ? http.setGlobalProxyFromEnv : undefined;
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
    diag('bench', `${error.code}：出站代理预检失败，已绕过代理直连；本次出口为真实 IP。`
      + '（若更要保住代理这一出口身份，设 network.proxyOnUnavailable="fail"，届时本题直接交失败说明）');
    return { egress: 'direct' };
  }
  const bypass = [process.env.no_proxy || process.env.NO_PROXY, 'localhost', '127.0.0.1', '::1', ...hosts].filter(Boolean).join(',');
  for (const key of PROXY_KEYS) {process.env[key] = selected;}
  process.env.NO_PROXY = bypass;
  process.env.no_proxy = bypass;
  process.env.NODE_USE_ENV_PROXY = '1';
  install?.(process.env); // 走到这里 install 必已可用（否则 try 内已按 policy 降级或抛错）
  return { proxy: selected, egress: 'proxy' };
}
