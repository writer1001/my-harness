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
 *    进程级异常（配置读不到、装配失败、落盘失败）才走非零，此时根本没有结果块；
 * 3. **一切落盘锚在启动时的 cwd**（Runner 每题给独立临时目录），仓库根只读不写——
 *    root 注入链：request → buildRuntime({ root }) → MountContext.root → 各文件工具。
 */
import { join, resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { loadConfig, type ResolvedConfig } from '../config/loader.js';
import { buildRuntime, runAndRecord } from '../app/runtime.js';
import { createSilentViewer } from '../cli/turn-view.js';
import { createLLMProvider, probeModels } from '../implementations/llm/index.js';
import { extractText } from '../core/agent-loop/index.js';
import type { AgentRunResult } from '../core/agent-loop/index.js';
import type { Message } from '../types/index.js';
import { diag, writeAnswerSync, writeError } from '../utils/logger.js';
import { exportTraceLines } from './trace-export.js';
import { collectOutputs, snapshotFiles } from './outputs.js';
import { redact, secretValues } from './redact.js';

/** parse-args 的 bench 分支交下来的任务书。 */
export interface BenchRequest {
  readonly baseUrl: string;   // 平台给的模型服务地址（/chat/completions 挂在它下面）
  readonly key: string;       // 平台给的临时凭据（不得出现在任何输出里）
  readonly text: string;      // 完整提示词原文
  readonly configPath?: string;
  readonly profile?: string;
}

/** 平台轨迹文件名（落在工作目录；outputs 盘点时排除自身）。 */
const TRACE_FILE_NAME = 'hb-trace.jsonl';
/** 结果标记——Runner 按这对标记取 JSON，标记外内容一律忽略。 */
const RESULT_OPEN = '<hb_result>';
const RESULT_CLOSE = '</hb_result>';

/** 跑完一题并打印结果块；返回仅代表"交卷动作已发生"。 */
export async function runBench(request: BenchRequest): Promise<void> {
  const workdir = resolve(process.cwd());
  const config = await loadConfig(request.configPath);
  const cfg = benchScopedConfig(config, workdir);

  const model = await resolveModel(cfg, request);
  const provider = createLLMProvider({
    type: 'openai-chat',
    baseUrl: request.baseUrl,
    model,
    apiKey: request.key,
    supportsTools: cfg.bench.supportsTools,
  });

  diag('bench', `工作目录 ${workdir} · 模型 ${model} · 整题预算 ${cfg.bench.budgetMs}ms · 单调用硬顶 ${cfg.bench.toolCapMs}ms`);

  const runtime = await buildRuntime(cfg, {
    llm: provider,
    root: workdir,
    profile: request.profile ?? cfg.bench.profile,
    ...(cfg.bench.toolCapMs > 0 ? { toolTimeoutCapMs: cfg.bench.toolCapMs } : {}),
  });

  const before = await snapshotFiles(workdir);
  // 整题挂钟预算：到点即运行级取消（循环补全调用-结果配对后收场），把剩余时间留给落盘与交卷。
  const result = await runAndRecord(
    runtime, request.text, createSilentViewer(), undefined,
    AbortSignal.timeout(cfg.bench.budgetMs),
  );
  diag('bench', `本轮收场 ${result.finishReason} · ${result.turns} 轮 · ${result.toolCallsCount} 次工具调用`);

  await finalize(runtime.session.getHistory(), request, result, workdir, before, cfg);
}

/**
 * 收尾三连：轨迹落盘 → 产物盘点 → 结果块。任何一步失败都抛出（交不出块，main 置非零）。
 */
async function finalize(
  history: readonly Message[], request: BenchRequest, result: AgentRunResult,
  workdir: string, before: Awaited<ReturnType<typeof snapshotFiles>>, cfg: ResolvedConfig,
): Promise<void> {
  // 敏感值集合：本题 key + 本地所有已配凭据（工具报错可能回显配置内容，宁可多滤）。
  const secrets = secretValues([request.key, cfg.searchApiKey, ...cfg.llmProviders.map((p) => p.apiKey)]);

  const tracePath = join(workdir, TRACE_FILE_NAME);
  const lines = exportTraceLines(history, request.text);
  const traceBody = lines.map((line) => redact(JSON.stringify(line), secrets)).join('\n') + '\n';
  await writeFile(tracePath, traceBody, 'utf8'); // 写完即关（writeFile 自带关闭）

  const outputs = await collectOutputs(workdir, before, secrets);
  const answer = redact(pickAnswer(result, history), secrets);
  const block = JSON.stringify({ answer, outputs, trace: tracePath });

  // 标记块走同步写出口（logger 单口），三行写完整块才算交卷；随后立即退出——
  // 评测环境里任何残留 handle（保活连接、计时器）都不该赌它自己会散。
  writeAnswerSync(RESULT_OPEN);
  writeAnswerSync(block);
  writeAnswerSync(RESULT_CLOSE);
  process.exit(0);
}

/**
 * 把"本题的落盘世界"钉进配置：trace 与响应缓存放进工作目录（跨题隔离——写到仓库根
 * 会把上一题的缓存/历史带进下一题），AI 命名关掉（装饰性调用在限时环境里是纯浪费）。
 * 搜索 key、代理等仍来自个人配置——评测复用个人出口是有意取舍，见 src/bench/README.md。
 */
function benchScopedConfig(config: ResolvedConfig, workdir: string): ResolvedConfig {
  return {
    ...config,
    traceDir: join(workdir, 'traces'),
    traceAutoTitle: false,
    cache: { ...config.cache, dir: join(workdir, '.cache', 'web') },
  };
}

/**
 * 模型名三级取信（平台参数不含模型名——这是契约里唯一必须现场决策的缺口）：
 * bench.model 显式配置 → GET /models 第一项 → 本地配置首个 provider 的模型名。
 * 每级都留一行 stderr 依据：成绩出现分歧时，先要能回答"那次跑的到底是哪个模型"。
 */
async function resolveModel(cfg: ResolvedConfig, request: BenchRequest): Promise<string> {
  if (cfg.bench.model !== undefined) {return cfg.bench.model;}
  const probe = await probeModels({ baseUrl: request.baseUrl, apiKey: request.key });
  const first = probe.names?.[0];
  if (first !== undefined) {
    const total = probe.names?.length ?? 0;
    diag('bench', `模型名取自 ${request.baseUrl}/models：${first}${total > 1 ? `（清单共 ${total} 项，取第一项——如非目标模型请配 bench.model）` : ''}`);
    return first;
  }
  const fallback = cfg.llmProviders[0]?.model ?? 'default';
  diag('bench', `拿不到模型清单（${probe.error ?? '空结果'}），回退配置默认名 ${fallback}——跑真实评测前务必确认`);
  return fallback;
}

/**
 * answer 取"最后一段有内容的助手话"：预算到点取消时 result.text 为空，但历史里
 * 可能已有阶段性结论——部分交付优于空串。全空时交一句实话而不是空字符串：
 * 空 answer 与"运行失败：原因"在判分上同为零分，后者至少让人能审计这一题死在哪。
 */
function pickAnswer(result: AgentRunResult, history: readonly Message[]): string {
  if (result.text !== '') {return result.text;}
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i];
    if (message === undefined || message.role !== 'assistant') {continue;}
    const text = extractText(message).trim();
    if (text !== '') {return text;}
  }
  const reason = result.error !== undefined ? `：${result.error.slice(0, 200)}` : '';
  return `运行未产出答案（${result.finishReason}${reason}）`;
}

/** 供 main 的 catch 复用：bench 语境下的失败播报（写 stderr，stdout 保持只有标记块）。 */
export function reportBenchFailure(error: unknown): void {
  writeError(`bench 运行失败：${error instanceof Error ? error.message : String(error)}`);
}
