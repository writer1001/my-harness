/**
 * doctor.ts —— 适配器自检（`dsh doctor`）
 *
 * 存在理由：这个 harness 的失败大多不是"报错"，而是**静默降级**，只有真跑一次才暴露——
 * 评测里有一轮 5 题全零、总共只花 18.7 秒，原因是配置里那个代理端点根本不在线，而当时
 * 没有任何命令能在开跑之前告诉我这件事。同一类坑还有：模型名与网关不一致、角色文件写了
 * 不存在的工具名、本地预算大于平台硬限、产物账实漂移、历史里有坏行。
 * 本命令把这些"要到用时才知道"的事实一次摊开：每项给状态、一句实测结论、以及怎么办。
 *
 * 三条纪律：
 * 1. **只读**：不写盘、不改环境、不装全局代理、不删任何东西、不留临时文件。因此代理探测
 *    复用 `bench/proxy.ts` 抽出的 `probeProxyEndpoint`（只判端点通不通），而不是
 *    `selectBenchProxy`（它会改动本进程的出站配置）——诊断命令必须没有副作用。
 * 2. **不烧额度**：只做 `GET /models` 这类元数据往返与 TCP/TLS 预检；任何会产生 token 或
 *    消耗供应商配额的调用都不做。宁可少一项检查，也不让"跑个自检"变成一次消费。
 * 3. **采集与呈现分离**：`collectDoctorChecks` 只出事实（测试直接断言它），`renderChecks` 只排版。
 */
import { spawnSync } from 'node:child_process';
import { access, constants, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RETENTION } from '../core/agent-loop/fold.js';
import { probeModels, type ModelProbeResult } from '../implementations/llm/index.js';
import { probeProxyEndpoint, runtimeProxySupported, selectProxySource } from '../bench/proxy.js';
import { PREFERRED_BENCH_MODEL, preferPlatformModel } from '../bench/model.js';
import { ResponseCache } from '../implementations/cache/index.js';
import { auditArtifacts } from '../governance/audit.js';
import { listTraces } from '../trace/reader.js';
import { loadConfig, type ResolvedConfig } from '../config/loader.js';
import { parseJsonc } from '../utils/jsonc.js';
import { formatBytes } from '../utils/format.js';
import { projectRoot } from '../utils/project-root.js';
import { displayWidth, padDisplay } from '../utils/display.js';
import { stdoutStyle, writeAnswer } from '../utils/logger.js';

export type DoctorStatus = 'ok' | 'warn' | 'fail';
export type DoctorGroup = '配置' | '出口' | '后端' | '存储' | '依赖';

export interface DoctorCheck {
  readonly group: DoctorGroup;
  readonly name: string;
  readonly status: DoctorStatus;
  readonly fact: string;      // 实测结论，不是"应该没问题"
  readonly fix?: string;      // 仅在非 ok 时出现：下一步做什么
}

const PROBE_TIMEOUT_MS = 3_000;
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * 依赖注入口。
 *
 * 只为可测性开这一个口子：本命令的价值全在"哪些情况算阻断"的判定上，而真实网络
 * 无法在测试里复现"代理不在线"与"模型名不在清单"。不注入时走真实探测。
 * root 决定角色文件与产物账本的盘点位置（缺省项目根），测试据此指向临时目录。
 */
export interface DoctorDeps {
  readonly probe?: (options: { readonly baseUrl: string; readonly apiKey: string }) => Promise<ModelProbeResult>;
  readonly probeProxy?: (raw: string, signal: AbortSignal) => Promise<void>;
  readonly root?: string;
  /** 运行时代理 API 是否可用：真实运行取 Node 能力，测试注入覆盖两分支（版本体检不该等真机）。 */
  readonly proxyApiSupported?: boolean;
}

/** 采集全部检查项。永不 throw：单项失败即一条 fail，其余继续——"一次看全"是本命令的意义。 */
export async function collectDoctorChecks(configPath?: string, deps: DoctorDeps = {}): Promise<readonly DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  const add = (check: DoctorCheck): void => {out.push(check);};
  const probe = deps.probe ?? ((o: { baseUrl: string; apiKey: string }) => probeModels(o));
  const probeProxy = deps.probeProxy ?? ((raw: string, signal: AbortSignal) => probeProxyEndpoint(raw, signal));
  const root = deps.root ?? projectRoot();

  // —— 配置、预算、凭据 ——
  let config: ResolvedConfig | undefined;
  try {
    config = await loadConfig(configPath);
    add({ group: '配置', name: '装载与校验', status: 'ok', fact: `角色 ${config.profile} · ${config.llmProviders.length} 个后端 · trace ${config.traceDir}` });
  } catch (error: unknown) {
    add({ group: '配置', name: '装载与校验', status: 'fail', fact: reason(error), fix: '补齐 config.json 必填项，或用 --config 指定另一份' });
  }

  if (config !== undefined) {
    const { budgetMs, platformLimitMs, finalizeReserveMs, toolResultReserveMs, toolCapMs } = config.bench;
    const slack = platformLimitMs - budgetMs;
    add({
      group: '配置', name: '评测预算', status: slack >= 0 ? 'ok' : 'fail',
      fact: `预算 ${budgetMs}ms vs 平台硬限 ${platformLimitMs}ms（余量 ${slack}ms）· 收尾 ${finalizeReserveMs}ms · 模型收束 ${toolResultReserveMs}ms · 单工具顶 ${toolCapMs}ms`,
      ...(slack >= 0 ? {} : { fix: '本地预算不小于平台硬限时必然被强杀、交不出结果：把 bench.budgetMs 压到 platformLimitMs 之下，并留出启动开销与强杀抖动' }),
    });

    const noKey = config.llmProviders.flatMap((p, i) => (p.apiKey === '' ? [i] : []));
    add({
      group: '配置', name: '模型凭据', status: noKey.length === 0 ? 'ok' : noKey.length === config.llmProviders.length ? 'fail' : 'warn',
      fact: noKey.length === 0 ? `${config.llmProviders.length} 个后端都有凭据` : `缺凭据：#${noKey.join(' #')}`,
      ...(noKey.length === 0 ? {} : { fix: '写 llmProviders[].apiKey（空串留到真正发请求时才失败，是刻意的 fail-at-use）' }),
    });

    const search = config.searchApiKey.trim();
    const serper = (config.searchSerperKey ?? '').trim();
    // 实际链路 = 顺序表里"凭据齐备"的那几家；缺凭据的条目在工厂里被跳过。
    const chain = config.searchOrder.filter((b) => (b === 'serper' ? serper !== '' : b === 'tavily' ? search !== '' : true));
    add({
      group: '配置', name: '检索凭据', status: search === '' && serper === '' ? 'warn' : 'ok',
      fact: search === '' && serper === ''
        ? '未配置，web-search 会整轮失败'
        : `按序尝试 ${chain.join(' → ') || '（无可用后端）'}（主后端末 4 位 …${(serper !== '' ? serper : search).slice(-4)}）；本命令不试调用，以免消耗配额`,
      ...(search === '' && serper === '' ? { fix: '在 search.apiKey 写 Tavily Key，或 search.serperKey 写 Serper Key' } : {}),
    });

    // 角色文件的工具名是否都认识：不装配（装配有副作用），只做静态比对。
    // RETENTION 是本仓工具的全集登记表（覆盖由 test/fold.test.ts 执法），拿它当名单就无需
    // 再维护第二份工具清单——两处清单迟早漂移。
    const profile = config.profile;
    try {
      const doc = parseJsonc(await readFile(join(resolve(root, 'profiles'), `${profile}.json`), 'utf8')) as { tools?: unknown };
      const tools = Array.isArray(doc.tools) ? doc.tools.filter((t): t is string => typeof t === 'string') : [];
      const unknown = tools.filter((t) => RETENTION[t] === undefined);
      add({
        group: '配置', name: '角色工具面', status: tools.length === 0 ? 'fail' : unknown.length === 0 ? 'ok' : 'warn',
        fact: `${profile}: ${tools.length} 个工具${unknown.length === 0 ? '' : `；未登记 ${unknown.join(', ')}`}`,
        ...(unknown.length === 0 ? {} : { fix: '未登记的名字仍会尝试装载（外部插件合法），但发送期投影只能按"取不回来"保守处理，重取指引会说不保证' }),
      });
    } catch (error: unknown) {
      add({ group: '配置', name: '角色工具面', status: 'fail', fact: `profiles/${profile}.json 读不到：${reason(error)}`, fix: '角色文件缺失会让装配直接报错，不会静默换角色' });
    }
  }

  // —— 出口 ——
  // 来源判定复用 selectProxySource（env 优先），与实际出口同判据。此处曾写反成 config 优先：
  // 自检报"可达"的那台与实际走的那台不同，等于把排障方向带反。
  const choice = selectProxySource(config?.networkProxy);
  const egress = choice.proxy;
  if (egress === undefined || choice.source === 'none') {
    add({ group: '出口', name: '出站代理', status: 'ok', fact: '未配置代理，按直连出网（出口即本机 IP）' });
  } else {
    const began = Date.now();
    try {
      await probeProxy(egress, AbortSignal.timeout(PROBE_TIMEOUT_MS));
      const from = choice.source === 'env' ? '；来自进程环境变量（Runner 注入），非 config.network.proxy' : '；来自 config.network.proxy';
      add({ group: '出口', name: '出站代理', status: 'ok', fact: `${egress} 预检通过（${Date.now() - began}ms）${from}` });
    } catch (error: unknown) {
      const strict = config?.proxyOnUnavailable === 'fail';
      // env 那一支按契约不可绕开（绕开=平台看不见那次调用），fix 不能再说"绕过代理直连"；
      // proxyOnUnavailable 只作用于本机 config，对 Runner 注入的那台无效。
      const fix = choice.source === 'env'
        ? 'Runner 注入的代理不可绕开：检查 Runner 代理是否可达。本机调试想绕开就清掉代理环境变量，改 config 不管用'
        : strict
          ? 'proxyOnUnavailable=fail：评测不发出目标请求，直接交失败说明。要么让代理可达，要么显式改为 direct'
          : '评测会警告后绕过代理直连，本次出口为真实 IP。要么让代理可达，要么清空 network.proxy，免得每题都白等一次预检';
      add({ group: '出口', name: '出站代理', status: 'fail', fact: `${egress} 预检失败：${reason(error)}`, fix });
    }
  }
  // 缺 setGlobalProxyFromEnv 只在 env 来源时是阻断：那台代理必须走，旧 Node 会在出口装配处当场抛错、
  // 连预检的那一次模型调用都发不出去。config 来源还能按 policy 降级直连，不算硬阻断。
  if (choice.source === 'env' && !(deps.proxyApiSupported ?? runtimeProxySupported())) {
    add({
      group: '出口', name: '运行时代理 API', status: 'fail',
      fact: `当前 Node ${process.version} 缺少 http.setGlobalProxyFromEnv（Node 24+ 才有），Runner 注入的代理装配不起来`,
      fix: '评测机升级到 Node 24+；这一条不修，预检在发出模型调用之前就会失败',
    });
  }
  if (choice.configured !== undefined && choice.inherited !== undefined && choice.configured !== choice.inherited) {
    add({ group: '出口', name: '代理来源冲突', status: 'warn', fact: `config.network.proxy=${choice.configured} 与环境变量 ${choice.inherited} 不一致`, fix: '实际以环境变量为准（Runner 注入优先），config 那份被忽略；别把两处当成一处' });
  }

  // —— 后端可达与模型名 ——
  if (config !== undefined) {
    const probed = await Promise.all(config.llmProviders.map(async (p, i) => ({ i, p, r: await probe({ baseUrl: p.baseUrl, apiKey: p.apiKey }) })));
    for (const { i, p, r } of probed) {
      if (r.error !== undefined) {
        add({ group: '后端', name: `#${i} ${p.type}`, status: 'fail', fact: `${p.baseUrl} 取不到模型清单：${r.error}`, fix: '清单端点未开放不等于模型不可用，但地址或凭据错了就是跑不了：先核对二者' });
        continue;
      }
      const names = r.names ?? [];
      const listed = names.includes(p.model);
      // 名字不符有两种后果，处置完全不同：评测形态现场按 /models 取信（清单里有目标名就没事），
      // 日常对话才拿配置名硬要。不分开说就等于虚警——自检报的错在评测里根本不会发生。
      const preferred = preferPlatformModel(names) === PREFERRED_BENCH_MODEL ? PREFERRED_BENCH_MODEL : undefined;
      // 名字不符时必须把清单里真有什么说出来：只报"不含在用名"等于让人再去 curl 一次，
      // 而 doctor 的全部意义就是别再手工取证据。
      const preview = names.slice(0, 5).join(', ') + (names.length > 5 ? '…' : '');
      add({
        group: '后端', name: `#${i} ${p.type}`, status: listed ? 'ok' : 'warn',
        fact: `${names.length} 个模型可读${listed ? `，含在用名 ${p.model}` : `，但不含在用名 ${p.model}；清单给出 ${preview}`}${p.supportsTools ? '' : ' · 声明不支持原生工具调用，走文本协议兜底'}`,
        ...(listed || preferred === undefined
          ? { ...(listed ? {} : { fix: `把 ${p.baseUrl} 的 model 改成上面某个名字（注意大小写与版本后缀）` }) }
          : { fix: `评测形态不受此项影响（模型名取 /models，会选 ${preferred}）；但日常对话会拿 ${p.model} 去要——把 model 改成清单里的名字` }),
      });
    }
  }

  // —— 存储 ——
  const traceDir = resolve(config?.traceDir ?? 'traces');
  const entries = await listTraces(traceDir).catch(() => undefined);
  const dropped = entries === undefined ? 0 : entries.reduce((n, e) => n + (e.droppedLines ?? 0), 0);
  add({
    group: '存储', name: '历史会话', status: entries === undefined ? 'fail' : dropped === 0 ? 'ok' : 'warn',
    fact: entries === undefined ? `${traceDir} 读不到` : `${entries.length} 个会话${dropped === 0 ? '' : `；${dropped} 行解析失败被跳过`}`,
    ...(entries === undefined ? { fix: '确认 traceDir 存在可读（或 --outputdir 指对地方）' }
      : dropped === 0 ? {} : { fix: '坏行不致命，但会让续跑少一段对话：打开对应 .jsonl 看那几行，必要时删掉该会话' }),
  });
  await checkWritable(out, '历史目录', traceDir);

  if (config !== undefined) {
    if (config.cache.enabled) {
      const cache = new ResponseCache(config.cache);
      const stats = await cache.stats().catch(() => undefined);
      if (stats === undefined) {
        add({ group: '存储', name: '响应缓存', status: 'warn', fact: `${config.cache.dir} 读不到（首次写入时创建）` });
      } else {
        const share = config.cache.maxBytes > 0 ? stats.bytes / config.cache.maxBytes : 0;
        add({
          group: '存储', name: '响应缓存', status: share > 0.9 ? 'warn' : 'ok',
          fact: `${stats.entries} 条 · ${formatBytes(stats.bytes)}（配额 ${formatBytes(config.cache.maxBytes)} 的 ${Math.round(share * 100)}%）`,
          ...(share > 0.9 ? { fix: '逼近配额会开始淘汰最旧条目、命中率随之下降：加大 cache.maxMb，或把目录放在更快的盘上' } : {}),
        });
      }
      await checkWritable(out, '缓存目录', resolve(root, config.cache.dir));
    } else {
      add({ group: '存储', name: '响应缓存', status: 'warn', fact: 'cache.enabled=false：每个网页请求都走真实网络，投影折叠后的重取也要重跑', fix: '关缓存等于放弃"重发即命中"，折叠投影的省 token 前提随之失效' });
    }
  }

  const artifacts = await auditArtifacts(root).catch(() => undefined);
  add({
    group: '存储', name: '产物账实', status: artifacts === undefined ? 'fail' : artifacts.ghosts === 0 && artifacts.unlisted.length === 0 ? 'ok' : 'warn',
    fact: artifacts === undefined ? '账本读不到'
      : `${artifacts.listed} 行账目 · 幽灵行 ${artifacts.ghosts} · 未入账 ${artifacts.unlisted.length} 个（${formatBytes(artifacts.bytes)}）`,
    ...(artifacts === undefined ? { fix: 'output/manifest.jsonl 由写产物的工具生成，跑过一次再自检' }
      : artifacts.ghosts === 0 && artifacts.unlisted.length === 0 ? {}
        : { fix: 'dsh prune --orphans 预览，确认后 --apply；幽灵行只报告，永不销账' }),
  });

  // —— 外部依赖 ——
  for (const item of [
    { binary: 'yt-dlp', fix: '装进 Agent 运行环境的 PATH（媒体下载依赖它；缺失时该工具如实报错）' },
    { binary: 'aria2c', fix: '可选：装上后大文件直链下载支持断点续传' },
  ]) {
    const found = spawnSync(item.binary, ['--version'], { encoding: 'utf8', timeout: 3_000 });
    const first = found.stdout?.split('\n')[0]?.trim() ?? '';
    const ready = found.status === 0;
    add({
      group: '依赖', name: item.binary, status: ready ? 'ok' : 'warn',
      fact: ready ? (first === '' ? '可用' : first)
        : found.error === null || found.error === undefined ? '命令存在但不可执行' : `未找到（${found.error.message}）`,
      // 只在不对劲时给下一步：正常项挂一行"怎么办"会把注意力抓错地方（真跑时就错了这一条）。
      ...(ready ? {} : { fix: item.fix }),
    });
  }
  add(await probeChromium());

  return out;
}

/** 目录存在性与写权限。不实际落盘：诊断命令留下临时文件本身就是缺陷。 */
async function checkWritable(out: DoctorCheck[], name: string, dir: string): Promise<void> {
  if (!existsSync(dir)) {
    out.push({ group: '存储', name, status: 'ok', fact: `${dir} 尚不存在（首次使用时创建）` });
    return;
  }
  const info = await stat(dir).catch(() => undefined);
  if (info !== undefined && !info.isDirectory()) {
    out.push({ group: '存储', name, status: 'fail', fact: `${dir} 不是目录`, fix: '把它换成目录，或在配置里改路径' });
    return;
  }
  try {
    await access(dir, constants.W_OK);
    out.push({ group: '存储', name, status: 'ok', fact: `${dir} 存在且可写` });
  } catch (error: unknown) {
    out.push({ group: '存储', name, status: 'fail', fact: `${dir} 不可写：${reason(error)}`, fix: '修目录权限，或在配置里换到可写位置' });
  }
}

async function probeChromium(): Promise<DoctorCheck> {
  try {
    const { chromium } = await import('playwright');
    const path = chromium.executablePath();
    const ready = existsSync(path);
    return {
      group: '依赖', name: 'chromium', status: ready ? 'ok' : 'warn',
      fact: ready ? path : `二进制不在登记路径（${path}）`,
      ...(ready ? {} : { fix: 'web-render 起不来：pnpm exec playwright install chromium' }),
    };
  } catch (error: unknown) {
    return { group: '依赖', name: 'chromium', status: 'warn', fact: `playwright 未就绪：${reason(error)}`, fix: 'pnpm install 后执行 pnpm exec playwright install chromium' };
  }
}

const MARK: Record<DoctorStatus, string> = { ok: '✓', warn: '!', fail: '✗' };

/** 呈现：按组分段、名称列对齐。状态用字符不用色块，重定向到文件仍可读（logger 在非 TTY 自行去色）。 */
export function renderChecks(checks: readonly DoctorCheck[]): string {
  const groups: DoctorGroup[] = [];
  for (const check of checks) {
    if (!groups.includes(check.group)) {groups.push(check.group);}
  }
  const width = checks.reduce((max, c) => Math.max(max, displayWidth(c.name)), 0);
  const paint: Record<DoctorStatus, (s: string) => string> = {
    ok: (s) => stdoutStyle.green(s), warn: (s) => stdoutStyle.amber(s), fail: (s) => stdoutStyle.rose(s),
  };
  const blocks = groups.map((group) => {
    const rows = checks.filter((c) => c.group === group).map((c) => {
      const head = `  ${paint[c.status](MARK[c.status])} ${padDisplay(c.name, width)}  ${c.fact}`;
      return c.fix === undefined ? head : `${head}\n    ${stdoutStyle.dim(`怎么办：${c.fix}`)}`;
    });
    return `${stdoutStyle.bold(group)}\n${rows.join('\n')}`;
  });
  const tally = (s: DoctorStatus): number => checks.filter((c) => c.status === s).length;
  const summary = `合计 ${checks.length} 项 · ${stdoutStyle.green(`${tally('ok')} 正常`)} · ${stdoutStyle.amber(`${tally('warn')} 需注意`)} · ${stdoutStyle.rose(`${tally('fail')} 阻断`)}`;
  return `—— 适配器自检（只读：不写盘、不改代理、不烧额度）——\n\n${blocks.join('\n\n')}\n\n${summary}\n先看"阻断"项：它意味着一次真实运行会在某个环节静默失败。`;
}

/** 命令入口：采集 → 呈现 → 退出码（有 fail 即 1，便于脚本与 CI 判定）。 */
export async function runDoctor(options: { readonly configPath?: string }): Promise<void> {
  const checks = await collectDoctorChecks(options.configPath);
  writeAnswer(renderChecks(checks));
  if (checks.some((c) => c.status === 'fail')) {process.exitCode = 1;}
}
