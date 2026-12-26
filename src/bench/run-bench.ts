/**
 * run-bench.ts —— 评测外壳主流程：一次启动 = 一道题
 *
 * 形态与 CLI/面板并列（ports & adapters）：内核不为 bench 知道任何事，本层只把
 * 平台契约翻译成既有装配调用。允许复用 config/preset/app 层，绝不复制内核逻辑，
 * 也绝不为了通过校验放宽任何闸门（robots/SSRF/凭据名单照旧）。
 *
 * 三条收尾铁律（顺序不可换）：
 * 1. **先落盘后打印**——`<hb_result>` 出现即宣告产物与轨迹全部就绪；
 * 2. **交得出结果就 0，交不出才非零**——超时/失败仍计入分母，部分交付优于全丢；
 *    进程级异常（配置读不到、装配失败、轨迹写不进）才走非零，此时根本没有结果块；
 * 3. **题面世界锚在启动时的 cwd**（Runner 每题给独立临时目录），仓库根只写持久镜像。
 *
 * 交卷体只写平台文档里存在的字段。用量、题面、主机这类复盘信息进本地镜像——往一份被
 * 逐行严格校验的文件里塞未经验证的键，等于用零分换一个好看的本地记录。
 */
import { join, resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { loadConfig, type ResolvedConfig } from '../config/loader.js';
import { buildRuntime, runAndRecord, type BuiltRuntime } from '../app/runtime.js';
import { createSilentViewer } from '../cli/turn-view.js';
import { createLLMProvider, probeModels, type LLMProviderConfig } from '../implementations/llm/index.js';
import { extractText, type AgentRunResult } from '../core/agent-loop/index.js';
import type { ImageUrlPart, Message, MessageContent } from '../types/index.js';
import { diag, writeAnswerSync, writeError } from '../utils/logger.js';
import { projectRoot } from '../utils/project-root.js';
import { aborted } from '../utils/abort.js';
import { exportTraceLines } from './trace-export.js';
import { collectOutputs, snapshotFiles, writtenPaths } from './outputs.js';
import { redact, secretValues } from './redact.js';
import { RESULT_OPEN, RESULT_CLOSE, TRACE_FILE_NAME, MAX_TRACE_BYTES, CAP_LEVELS, SUBMIT_CAPS, MIRROR_CAPS, type TraceCaps } from './contract.js';
import { mirrorRun } from './mirror.js';
import { isBenchFlashModel, PREFERRED_BENCH_MODEL, preferPlatformModel } from './model.js';
import { attachmentMask } from './attachments.js';
import { ProxyUnavailableError, createResilientModelFetch, selectBenchProxy, type BenchEgress, type BenchEgressSource } from './proxy.js';

/** parse-args 的 bench 分支交下来的任务书。 */
export interface BenchRequest {
  readonly baseUrl: string;   // 平台给的模型服务地址（/chat/completions 挂在它下面）
  readonly key: string;       // 平台给的临时凭据（不得出现在任何输出里）
  readonly text: string;      // 完整提示词原文
  readonly configPath?: string;
  readonly profile?: string;
}

/** 一次作答的结果。attempt 区分"首发带图"与"被拒后纯文本重试"，供镜像记录。 */
interface Attempt {
  readonly runtime: BuiltRuntime;
  readonly result: AgentRunResult;
  readonly usedImages: boolean;
  readonly prompt: string;
  readonly attempt: 'first' | 'text-after-image-rejection';
}

/** 交卷体里的一项产物：相对路径与正文。 */
interface BenchOutputEntry {
  readonly path: string;
  readonly content: string;
}

/** 本地镜像的参数包：一次交卷后要落下的全部复盘材料。 */
interface MirrorArgs {
  readonly cfg: ResolvedConfig;
  readonly startedAt: string;
  readonly started: number;
  readonly run: Attempt;
  readonly host: string;
  readonly model: string;
  readonly clean: (text: string) => string;
  readonly redactOnly: (text: string) => string;
  readonly workdir: string;
  readonly outputs: readonly { readonly path: string }[];
  readonly omitted: number;
  readonly egress: BenchEgress;
  readonly egressSource: BenchEgressSource;
  readonly attachments: number;
  readonly proxyPreflightMs: number;
  readonly vision: boolean;
  readonly trace: string;
  readonly block: string;
  readonly runDeadline: number;
}

/** 模型名解析的入参：模型专用 fetch 必须指向 Runner 代理，不能用工具的全局 fetch。 */
interface ModelResolveInput {
  readonly cfg: ResolvedConfig;
  readonly request: BenchRequest;
  readonly signal: AbortSignal;
  readonly clean: (text: string) => string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * 平台地址只做三件把关：协议、内嵌凭据、片段。
 * userinfo 会把 key 带进 URL 文本并可能被改写成 Basic 认证；片段永远不会发到服务端，
 * 拼进端点等于静默改掉请求路径——两者都是"看着跑通了其实在打别处"。
 * 查询串**合法且必须保留**（网关常用 ?api-version=），端点拼接由 openai-compatible 按
 * URL 结构合并完成，不做字符串相加。
 */
export function platformHost(raw: string): string {
  let url: URL;
  try {url = new URL(raw);}
  catch {throw new Error(`模型地址不是合法 URL：${raw.slice(0, 120)}`);}
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {throw new Error('模型地址须为 HTTP(S)');}
  if (url.username !== '' || url.password !== '') {throw new Error('模型地址不得内嵌凭据');}
  if (url.hash !== '') {throw new Error('模型地址不得带片段（片段不会发往服务端，拼进端点会改掉请求路径）');}
  return url.hostname;
}

/**
 * 题面原文保留；显式的 Markdown 图片链接（`![alt](url)`）额外作为图片片段交给模型。
 * 不做"看着像链接就去抓图"的猜测：把任意 URL 当图片会让模型看到题目没给它看的东西。
 */
export function promptContent(text: string, vision: boolean): string | MessageContent {
  if (!vision) {return text;}
  const images: ImageUrlPart[] = [];
  for (const match of text.matchAll(/!\[[^\]\n]*\]\(<?(https?:\/\/[^\s<>)]+)>?\)/gi)) {
    const url = match[1];
    if (url !== undefined && URL.canParse(url)) {images.push({ type: 'image_url', imageUrl: { url } });}
  }
  return images.length === 0 ? text : [{ type: 'text', text }, ...images];
}

/** 端点拒绝图片的判据：宁可多试一次纯文本，也不让一题因为附件形态直接零分。 */
function looksLikeImageRejection(error: string | undefined): boolean {
  if (error === undefined) {return false;}
  return /\b400\b|image|vision|multi[- ]?modal|content[- ]policy/i.test(error);
}

/** 跑完一题并打印结果块；返回仅代表"交卷动作已发生"。 */
export async function runBench(request: BenchRequest): Promise<void> {
  const started = performance.now();
  const startedAt = new Date().toISOString();
  const host = platformHost(request.baseUrl);
  let cfg = benchScopedConfig(await loadConfig(request.configPath), resolve(process.cwd()));
  const { bench } = cfg;
  if (bench.budgetMs >= bench.platformLimitMs || bench.finalizeReserveMs + bench.toolResultReserveMs + bench.toolCapMs > bench.budgetMs) {
    throw new Error('评测预算不合法：bench.budgetMs 须低于 platformLimitMs，且须容纳收尾、模型收束和一次完整工具调用');
  }
  const template = cfg.llmProviders[bench.providerIndex];
  if (template === undefined) {throw new Error('bench.providerIndex 超出 llmProviders 范围');}

  // 一个绝对期限，两个视图：signal 到点真打断在途调用；remainingWorkMs 让循环提前不再开新轮。
  const workDeadline = started + bench.budgetMs - bench.finalizeReserveMs;
  const runDeadline = started + bench.budgetMs;
  const remainingWorkMs = (): number => Math.max(0, workDeadline - performance.now());
  const controller = new AbortController();
  const killer = setTimeout(() => {controller.abort();}, Math.max(0, workDeadline - performance.now()));

  // 敏感值集合：本题 key + 本地所有已配凭据（工具报错可能回显配置内容，宁可多滤）。
  // 脱敏名单必须跟着凭据走：检索后端多一家，就多一把可能被错误文案原样带回的 Key。
  const secrets = secretValues([request.key, cfg.searchKeys.tavily, cfg.searchKeys.serper,
    ...cfg.llmProviders.map((p) => p.apiKey)]);
  // 两道过滤合成一个 clean：凭据一律替换，而题面自己给出的附件签名链接换成附件编号——
  // 后者是平台文档的硬要求（"轨迹中只保留附件编号，省略带签名的链接"），不是卫生偏好。
  // 只遮题面给过的那几条 URL，不按"看着像签名"猜：误伤会把答案的证据一起抹掉。
  const attachments = attachmentMask(request.text);
  const clean = (text: string): string => attachments.apply(redact(text, secrets));
  // 本地镜像不参与交卷，题面字段留原文（签名链接会过期，但复盘要看清题面到底写了什么）。
  const redactOnly = (text: string): string => redact(text, secrets);

  try {
    diag('bench', `平台模型主机 ${clean(host)} · 平台限时 ${bench.platformLimitMs}ms · 本地预算 ${bench.budgetMs}ms（含落盘 ${bench.finalizeReserveMs}ms、模型收束 ${bench.toolResultReserveMs}ms）· 单调用硬顶 ${bench.toolCapMs}ms${attachments.count > 0 ? ` · 题面含 ${attachments.count} 个附件链接，轨迹与答案里换成附件编号` : ''}`);
    if (bench.platformLimitMs > 60_000) {
      // 启动预检与正式数据集的限时不同，而两者共用同一条命令行。
      // 平台又不传限时，只能由配置表态。把这一点在 stderr 说破：超 60s 的配置若拿去跑预检会被强杀。
      diag('bench', '提醒：若这次跑的是启动预检（限时 60s），把 bench.platformLimitMs/budgetMs 压到 60000/52000 以内，否则会在交卷前被强杀');
    }
    const workdir = resolve(process.cwd());
    const tracePath = join(workdir, TRACE_FILE_NAME);
    const proxyStarted = performance.now();
    let egress: BenchEgress = 'none';
    let egressSource: BenchEgressSource = 'none';
    let llmFetch: typeof fetch | undefined;
    try {
      // 出口选择见 proxy.ts：Runner 注入的环境代理承担模型核验（经 llmFetch 显式使用），
      // 工具全局出口与浏览器改用本地配置代理（bypass 名单只在 config 来源分支生效）。
      const { proxy, egress: mode, source, llmProxy, llmCa } = await selectBenchProxy(cfg.networkProxy, cfg.proxyOnUnavailable ?? 'direct',
        cfg.llmProviders.flatMap((p) => {
          if (!URL.canParse(p.baseUrl)) {return [];}
          const localHost = new URL(p.baseUrl).hostname;
          return localHost === host ? [] : [localHost];
        }), controller.signal);
      egress = mode;
      egressSource = source;
      llmFetch = llmProxy !== undefined
        ? createResilientModelFetch({
            proxy: llmProxy,
            ...(llmCa !== undefined ? { ca: llmCa } : {}),
          })
        : undefined;
      const { networkProxy: _oldProxy, ...rest } = cfg;
      cfg = { ...rest, ...(proxy !== undefined ? { networkProxy: proxy } : {}) };
    } catch (error: unknown) {
      if (!(error instanceof ProxyUnavailableError)) {throw error;}
      const answer = clean(error.message);
      diag('bench', answer);
      const submitTrace = renderTrace([], request.text, clean, CAP_LEVELS, MAX_TRACE_BYTES, '交卷');
      await writeFile(tracePath, submitTrace, 'utf8'); // 先落盘再打印，与其它交卷路径同一条铁律
      const block = resultBlock(answer, [], tracePath);
      writeAnswerSync(block);
      // 交卷后再写本地镜像；镜像失败不影响成绩，但不留痕会使本题在本地无从复查。
      if (bench.persist) {
        try {
          await mirrorRun({
            root: projectRoot(), dir: bench.persistDir, workdir,
            trace: renderTrace([], request.text, clean, [MIRROR_CAPS], Number.POSITIVE_INFINITY, '镜像'),
            block: `${block}\n`, artifacts: [],
            summary: {
              startedAt, durationMs: Math.round(performance.now() - started),
              host: clean(host), model: '未解析（出口预检失败即收场）', vision: false,
              egress: 'blocked', egressSource, attachments: attachments.count,
              proxyPreflightMs: Math.round(performance.now() - proxyStarted),
              prompt: redactOnly(request.text), finishReason: 'proxy-unavailable',
              turns: 0, toolCalls: 0, outputCount: 0, omittedOutputs: 0, retriedWithoutImages: false,
              error: answer.slice(0, 300),
            },
          });
        } catch (mirrorError: unknown) {
          const reason = mirrorError instanceof Error ? mirrorError.message : String(mirrorError);
          diag('bench', `本地镜像未完成，不影响交卷：${clean(reason)}`);
        }
      }
      process.exit(0);
    }
    const proxyPreflightMs = Math.round(performance.now() - proxyStarted);
    // Runner 代理时模型调用单独绑定 Runner 代理（含其 CA 与认证）；无 Runner 代理时沿用全局工具出口。
    const model = await resolveModel({
      cfg, request, signal: controller.signal, clean,
      ...(llmFetch !== undefined ? { fetchImpl: llmFetch } : {}),
    });
    const before = await snapshotFiles(workdir);
    // 平台固定 OpenAI Chat 方言与地址/凭据；能力声明（视觉/工具）从继承项取，可被 bench 覆盖。
    const baseConfig: LLMProviderConfig = {
      ...template, type: 'openai-chat', baseUrl: request.baseUrl, model, apiKey: request.key,
      supportsTools: bench.supportsTools ?? template.supportsTools,
      ...(llmFetch !== undefined ? { fetchImpl: llmFetch } : {}),
    };

    const attempt = async (vision: boolean, retried: boolean): Promise<Attempt> => {
      const content = promptContent(request.text, vision);
      const runtime = await buildRuntime(cfg, {
        llm: createLLMProvider({ ...baseConfig, supportsVision: vision }),
        root: workdir,
        profile: request.profile ?? bench.profile,
        toolTimeoutCapMs: bench.toolCapMs,
        remainingWorkMs,
        toolResultReserveMs: bench.toolResultReserveMs,
        // 剩余寿命不足 12 秒的采集模型请求会被掐断并触发平台代理判链路异常，改提前走收束轮。
        minModelCutoffMs: 60_000,
      });
      const result = await runAndRecord(runtime, request.text, createSilentViewer(), () => {}, controller.signal, content);
      return { runtime, result, usedImages: typeof content !== 'string', prompt: request.text, attempt: retried ? 'text-after-image-rejection' : 'first' };
    };

    // 视觉开关：省略时继承所选 provider 的声明，都不给就不发送图片。
    const vision = cfg.bench.supportsVision ?? template.supportsVision ?? false;
    let run = await attempt(vision, false);
    // 视觉兼容面在真实网关上是赌注：不少兼容端点只收内联字节，见 URL 就 400。
    // 首发带图且第一 call 就被拒、预算还够 → 纯文本重试一次：答得差胜过整题零分。
    if (run.usedImages && run.result.finishReason === 'error' && looksLikeImageRejection(run.result.error)
      && remainingWorkMs() > 20_000) {
      diag('bench', '端点拒绝了图片输入，改用纯文本重试一次');
      run = await attempt(false, true);
    }

    const history = run.runtime.session.getHistory();
    // 交卷体按预算收缩字段，本地镜像留宽松档：平台受上传窗口约束，复盘不受。
    const trace = renderTrace(history, request.text, clean, CAP_LEVELS, MAX_TRACE_BYTES, '交卷');
    await writeFile(tracePath, trace, 'utf8'); // 写完即关（writeFile 自带关闭）

    const { outputs, omitted } = await collectOutputs(workdir, before, secrets, request.text, writtenPaths(history));
    const answer = clean(pickAnswer(run.result, history)
      + (omitted > 0 ? `\n\n产物仅提交最相关的 ${outputs.length} 项，另省略 ${omitted} 项。` : ''));
    const block = resultBlock(answer, outputs, tracePath);
    writeAnswerSync(block);
    if (bench.persist && performance.now() < runDeadline) {
      const mirrorTrace = renderTrace(history, request.text, clean, [MIRROR_CAPS], Number.POSITIVE_INFINITY, '镜像');
      await mirrorOrFail({ cfg, startedAt, started, run, host, model, vision, clean, redactOnly, workdir, outputs, omitted, trace: mirrorTrace, block, runDeadline, egress, egressSource, attachments: attachments.count, proxyPreflightMs });
    }
    process.exit(0);
  } finally {
    clearTimeout(killer);
  }
}

/** 避免正文里的尖括号提前终结结果块。 */
function resultBlock(answer: string, outputs: readonly BenchOutputEntry[], trace: string): string {
  const json = JSON.stringify({ answer, outputs, trace }).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  return `${RESULT_OPEN}\n${json}\n${RESULT_CLOSE}`;
}

/** 镜像是复盘材料：失败只诊断，绝不阻断交卷（同 cache/manifest 的降级纪律）。 */
async function mirrorOrFail(args: MirrorArgs): Promise<void> {
  const { cfg, startedAt, started, run, host, model, vision, clean, redactOnly, workdir, outputs, omitted, trace, block, runDeadline, egress, egressSource, attachments, proxyPreflightMs } = args;
  const wait = Math.min(5_000, Math.max(0, runDeadline - performance.now()));
  if (wait === 0) {diag('bench', '收尾预算已用尽，跳过本地镜像'); return;}
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      mirrorRun({
        root: projectRoot(), dir: cfg.bench.persistDir, workdir, trace, block: `${block}\n`,
        artifacts: outputs.map((o) => o.path),
        summary: {
          startedAt,
          egress, egressSource, attachments, proxyPreflightMs,
          durationMs: Math.round(performance.now() - started),
          host: clean(host),
          model: clean(model),
          vision,
          // 镜像题面只过凭据、不遮附件链接：本地复盘需要那条 URL 去判断图片到底能不能取到。
          prompt: redactOnly(run.prompt),
          finishReason: run.result.finishReason,
          turns: run.result.turns,
          toolCalls: run.result.toolCallsCount,
          outputCount: outputs.length,
          omittedOutputs: omitted,
          retriedWithoutImages: run.attempt === 'text-after-image-rejection',
          ...(run.result.finalized === true ? { finalized: true } : {}),
          ...(run.result.usage !== undefined ? { usage: run.result.usage } : {}),
          ...(run.result.error !== undefined ? { error: clean(run.result.error).slice(0, 300) } : {}),
        },
      }),
      new Promise<never>((_, reject) => {timer = setTimeout(() => {reject(new Error('镜像等待超时'));}, wait);}),
    ]);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    diag('bench', `本地镜像未完成，不影响交卷：${clean(reason)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 把"本题的落盘世界"钉进配置：内部 traceDir 放进工作目录（跨题隔离——写到仓库根会把
 * 上一题的历史带进下一题），AI 命名关掉（装饰性调用在限时环境里是纯浪费）。
 * 响应缓存**沿用配置目录但只读**：命中即省时间与额度，而评测不把自己的抓取写进共享池——
 * 既不污染日常使用，也不让下一题白拿上一题新抓的内容（复用只发生在此前已存在的条目上）。
 */
export function benchScopedConfig(config: ResolvedConfig, workdir: string): ResolvedConfig {
  return {
    ...config,
    traceDir: join(workdir, 'traces'), traceAutoTitle: false, cache: { ...config.cache, readOnly: true },
    // 配额只在这里注入：日常装配传 0（不限），题内才有"够用即可"的边界。
    webFetchQuota: config.bench.maxWebFetchCalls,
    webSearchQuota: config.bench.maxWebSearchCalls,
  };
}

export { PREFERRED_BENCH_MODEL, preferPlatformModel } from './model.js';

/** 模型清单探测上限：它只决定"用哪个模型名"，不到就回退配置名，不能让辅助信息吃掉题预算。 */
const MODEL_PROBE_MS = 4_000;


/**
 * 模型名取信（平台参数不含模型名——这是契约里唯一必须现场决策的缺口）：
 * bench.model 显式配置 → GET /models（目标 Flash 优先）。
 *
 * 探测失败**不回退**到 llmProviders 里的日常模型名：日常名（如 deepseek-chat）
 * 与平台签发的临时凭据并不匹配，静默拿它发请求会用错误模型跑完整题，
 * 还表现为"跑通了但成绩莫名偏低"。宁可明确报错，也不交一份口径不明的成绩。
 * 每级都留一行 stderr 依据：成绩出现分歧时，先要能回答"那次跑的到底是哪个模型"。
 */
async function resolveModel(input: ModelResolveInput): Promise<string> {
  const { cfg, request, signal, clean, fetchImpl } = input;
  if (cfg.bench.model !== undefined) {
    diag('bench', `模型名取自 bench.model：${clean(cfg.bench.model)}`);
    return cfg.bench.model;
  }
  if (aborted(signal)) {throw new Error('模型清单探测前已被取消');}
  const probe = await probeModels({
    baseUrl: request.baseUrl, apiKey: request.key, signal, timeoutMs: MODEL_PROBE_MS,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });
  const picked = preferPlatformModel(probe.names ?? []);
  if (picked !== undefined) {
    const reason = isBenchFlashModel(picked) ? '匹配目标 Flash 系列' : `清单未列 ${PREFERRED_BENCH_MODEL}*，取第一项`;
    diag('bench', `模型名取自 /models：${clean(picked)}（${reason}）`);
    return picked;
  }
  throw new Error(`无法从平台 /models 取得模型名（${clean(probe.error ?? '清单为空')}）；请显式设置 bench.model，拒绝回退到日常配置模型名`);
}

/**
 * answer 取"最后一段收束的助手话"。
 *
 * 不能简单倒着找第一段有内容的话：预算到点时最后那条几乎总是**带工具调用的意图句**
 * （"现在我来生成 answer.txt"），把它当最终答案交上去，等于用半截话冒充结论。
 * 判据用结构事实而不是措辞猜测——带 toolCalls 的助手消息是"我打算做"，不带的才是"我做完了"。
 * 只剩意图句时交出去并标明未收束；没有助手话时退到中止前成功取回的工具结果，同样标明；
 * 两者都无才交失败说明，使未产出答案的一轮仍可审计。
 */
export function pickAnswer(result: AgentRunResult, history: readonly Message[]): string {
  if (result.text.trim() !== '' && (result.finishReason === 'stop' || result.finalized === true)) {return result.text;}
  let intentFallback = '';
  for (const message of [...history].reverse()) {
    if (message.role !== 'assistant') {continue;}
    const text = extractText(message).trim();
    if (text === '') {continue;}
    if (message.toolCalls === undefined || message.toolCalls.length === 0) {return text;}
    // 倒着找的第一条往往是意图句（"现在我来生成文件"）：它只作兜底，继续往前找真正收束过的那条。
    if (intentFallback === '') {intentFallback = text;}
  }
  if (intentFallback !== '') {return `（本轮未收束，以下为中止前的过程叙述，非最终结论）\n${intentFallback}`;}
  // 已核实的事实优先于失败说明，但须标明非最终结论，不冒充答案。
  const leads = compileToolLeads(history);
  if (leads !== '') {
    const reason = result.error !== undefined ? `（${result.finishReason}：${result.error.slice(0, 120)}）` : `（${result.finishReason}）`;
    return `本轮未收束${reason}；以下为中止前成功取回的资料片段，仅供线索参考，非最终结论：\n${leads}`;
  }
  const reason = result.error !== undefined ? `：${result.error.slice(0, 200)}` : '';
  return `运行未产出答案（${result.finishReason}${reason}）`;
}

/**
 * 中止前的资料片段：倒着取最近两条"像正文"的工具结果，各截 600 字。
 * 工具消息的内容在 tool_result 部件里（extractText 只取 text 部件，对工具消息恒为空），
 * 故直接读部件；isError 回执与"未命中/纯 HTTP 码"这类不含可核实事实的短回执不当线索
 * ——把它们当资料交上去就是拿报错冒充答案。
 */
function compileToolLeads(history: readonly Message[]): string {
  const leads: string[] = [];
  for (const message of [...history].reverse()) {
    if (leads.length >= 2) {break;}
    if (message.role !== 'tool') {continue;}
    for (const part of message.content) {
      if (part.type !== 'tool_result' || part.isError) {continue;}
      const text = part.content.trim();
      if (text.length < 200 || /^(?:\[未命中\]|Tool "|被 robots|HTTP \d{3})/.test(text)) {continue;}
      leads.push(text.slice(0, 600));
      break; // 一条消息只取一段，不把整页正文都倒进答案
    }
  }
  return leads.reverse().join('\n\n———\n\n');
}

/**
 * 按体积预算渲染轨迹：从宽松档起逐级收缩字段长度，直到总量落进预算。
 * 收缩而不删行——平台要求 seq 从 0 连续、至少一行，丢行或跳号直接判 output_error。
 */
function renderTrace(
  history: readonly Message[], fallbackText: string, clean: (text: string) => string,
  levels: readonly TraceCaps[], budget: number, label: string,
): string {
  const render = (caps: TraceCaps): string => exportTraceLines(history, fallbackText, clean, caps)
    .map((line) => JSON.stringify(line)).join('\n') + '\n';
  let body = render(levels[0] ?? SUBMIT_CAPS);
  for (const [index, caps] of levels.entries()) {
    body = render(caps);
    if (Buffer.byteLength(body, 'utf8') <= budget) {
      if (index > 0) {diag('bench', `${label}轨迹超出预算，已收缩到第 ${index + 1} 档字段上限（过程事实保留，正文变短）`);}
      return body;
    }
  }
  // 收到最后一档仍超限（行极多的长会话）：保留结构交卷，超限事实说清楚，不静默丢行。
  if (Buffer.byteLength(body, 'utf8') > budget) {
    diag('bench', `${label}轨迹 ${Buffer.byteLength(body, 'utf8')} B 仍超预算 ${budget} B：按最小档交卷`);
  }
  return body;
}

/** 供 main 的 catch 复用：bench 语境下的失败播报（写 stderr，stdout 保持只有标记块）。 */
export function reportBenchFailure(error: unknown, key: string): void {
  const reason = error instanceof Error ? error.message : String(error);
  writeError(redact(`bench 运行失败：${reason}`, secretValues([key])).slice(0, 1_000));
}
