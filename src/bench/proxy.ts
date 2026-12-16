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
/** 出口从哪里来：env = Runner 注入的环境变量，config = 我自己在 config.json 里配的。 */
export type BenchEgressSource = 'env' | 'config' | 'none';

export interface BenchEgressChoice {
  readonly proxy?: string;
  readonly egress: BenchEgress;
  readonly source: BenchEgressSource;
}

/** 只看"会选中哪台代理、来自哪"的结果，无副作用。 */
export interface ProxySourceChoice {
  readonly proxy?: string;
  readonly source: BenchEgressSource;
  readonly inherited?: string;   // 进程环境变量里的代理（Runner 注入）
  readonly configured?: string;  // config.network.proxy（本机自配）
}

/**
 * 出口来源判定：env 优先于 config，两者同串视为 config。
 *
 * 抽成纯函数是为了让 `dsh doctor` 与实际出口共用一份判据。曾经 doctor 取 `configured ?? env`、
 * selectBenchProxy 取 `inherited ?? configured`：自检探活的是 config 那台，跑分走的是 env 那台，
 * 两个方向相反的结论同时摆出来，排障时只会把人带偏。顺序与"同串视为本机残留"的例外只此一处。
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

/** 当前 Node 能否装配运行时代理：版本体检与实际出口共用同一判据，避免各说各话。 */
export function runtimeProxySupported(): boolean {
  return typeof http.setGlobalProxyFromEnv === 'function';
}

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

/** 日志用的代理身份：只留协议与主机端口。带认证的环境代理含凭据，念出来就是泄。 */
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
 * 而我本机配的那台在评测机上根本不存在。旧版取的是 configured ?? env，顺序写反过一次：
 * 本地死代理盖住了平台代理，预检失败后又把环境删干净，平台永远看不见这次调用。
 *
 * 因而两种来源的待遇不同：
 * - **env**：继承即不改动——不预检、不绕开、不重写 NO_PROXY（平台自己设过）、不删任何键。
 *   探活在此没有决策价值（绕开代理本身就是违约），只白耗 60 秒限时里的 2 秒；
 *   代理真坏了，模型调用会当场失败，那才是准确的事实。
 * - **config**（只有我本机会走到）：仍按 policy 分流，预检失败可降级直连——
 *   代价是我自己的出口 IP 暴露，不涉及平台核验。bypass 名单也只放自有端点，
 *   **平台主机永不列入**（那等于亲手把该走代理的调用改成直连）。
 */
export async function selectBenchProxy(
  configured: string | undefined, policy: 'fail' | 'direct', bypassHosts: readonly string[], signal: AbortSignal,
): Promise<BenchEgressChoice> {
  // 来源判定与 dsh doctor 共用 selectProxySource：env 优先，与本机配置同串时按 config 处理
  // （那更像 shell 泄下来的残留，不是平台注入；否则本地调试会被一个死代理锁死）。
  const { proxy: selected, source } = selectProxySource(configured);
  if (selected === undefined || source === 'none') {return { egress: 'none', source: 'none' };}
  const install = runtimeProxySupported() ? http.setGlobalProxyFromEnv : undefined;

  if (source === 'env') {
    if (install === undefined) {throw new ProxyUnavailableError('当前 Node 不支持运行时代理配置，请升级 Node（平台的预检要求模型调用经过它的代理）');}
    install(process.env);   // 原样继承环境里的 HTTP_PROXY/HTTPS_PROXY/NO_PROXY 与临时 CA 配置
    process.env.NODE_USE_ENV_PROXY = '1';
    diag('bench', `出口=继承 Runner 注入的代理 ${proxyLabel(selected)}（不预检、不绕开；模型调用将经该代理，这是平台能核验的唯一通路）`);
    return { proxy: selected, egress: 'proxy', source };
  }

  // API 缺失本身也是一种"预检不可用"：放进 try 才有机会走 policy='direct' 的兜底。
  // 否则先在 try 外抛错，等于无视"显式允许直连"的配置，在旧 Node 上误伤 fail-closed。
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
    // 上一版这句只说"预检失败"，把真正的死因（连不上 / 超时 / 证书不认）弄丢了——
    // 而三者处置完全不同，现在把它写进去。
    diag('bench', `${error.code}：本地配置的代理 ${proxyLabel(selected)} 预检失败（${error.message.replace(/^PROXY_UNAVAILABLE：[^（]*（/, '').replace(/）。*$/, '')}），已绕过代理直连；本次出口为真实 IP。`
      + '（注意：平台启动预检要求模型调用经过它的代理，自行绕开会让预检看不到这次调用）');
    return { egress: 'direct', source };
  }
  const bypass = [process.env.no_proxy || process.env.NO_PROXY, 'localhost', '127.0.0.1', '::1', ...bypassHosts].filter(Boolean).join(',');
  for (const key of PROXY_KEYS) {process.env[key] = selected;}
  process.env.NO_PROXY = bypass;
  process.env.no_proxy = bypass;
  process.env.NODE_USE_ENV_PROXY = '1';
  install?.(process.env); // 走到这里 install 必已可用（否则 try 内已按 policy 降级或抛错）
  return { proxy: selected, egress: 'proxy', source };
}
