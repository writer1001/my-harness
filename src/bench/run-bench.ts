import { join, resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { loadConfig, type ResolvedConfig } from '../config/loader.js';
import { buildRuntime, runAndRecord } from '../app/runtime.js';
import { createSilentViewer } from '../cli/turn-view.js';
import { createLLMProvider, probeModels } from '../implementations/llm/index.js';
import { extractText, type AgentRunResult } from '../core/agent-loop/index.js';
import type { ImageUrlPart, Message, MessageContent } from '../types/index.js';
import { diag, writeAnswerSync, writeError } from '../utils/logger.js';
import { projectRoot } from '../utils/project-root.js';
import { exportTraceLines } from './trace-export.js';
import { collectOutputs, snapshotFiles } from './outputs.js';
import { redact, secretValues } from './redact.js';
import { RESULT_OPEN, RESULT_CLOSE, TRACE_FILE_NAME } from './contract.js';
import { mirrorRun } from './mirror.js';

export interface BenchRequest {
  readonly baseUrl: string;
  readonly key: string;
  readonly text: string;
  readonly configPath?: string;
  readonly profile?: string;
}

/** Preserve the original task text. Only explicit Markdown HTTP(S) images become image parts. */
export function promptContent(text: string, vision: boolean): string | MessageContent {
  if (!vision) {return text;}
  const images: ImageUrlPart[] = [];
  for (const match of text.matchAll(/!\[[^\]\n]*\]\(<?(https?:\/\/[^\s<>)]+)>?\)/gi)) {
    const url = match[1];
    if (url !== undefined && URL.canParse(url)) {images.push({ type: 'image_url', imageUrl: { url } });}
  }
  return images.length === 0 ? text : [{ type: 'text', text }, ...images];
}

/** Runner budget starts before configuration, model discovery and runtime assembly. */
export async function runBench(request: BenchRequest): Promise<void> {
  const started = performance.now();
  const startedAt = new Date().toISOString();
  const url = new URL(request.baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('模型地址须为无凭据、查询与片段的 HTTP(S) URL');
  }
  const config = await loadConfig(request.configPath);
  const workdir = resolve(process.cwd());
  const cfg = benchScopedConfig(config, workdir);
  const { bench } = cfg;
  const secrets = secretValues([request.key, cfg.searchApiKey, ...cfg.llmProviders.map((p) => p.apiKey)]);
  const clean = (text: string): string => redact(text, secrets);
  diag('bench', `平台模型主机 ${clean(url.hostname)} · 预算 ${bench.budgetMs}ms · 单调用硬顶 ${bench.toolCapMs}ms`);
  if (bench.finalizeReserveMs >= bench.budgetMs) {throw new Error('bench.finalizeReserveMs 必须小于 bench.budgetMs');}
  const template = cfg.llmProviders[bench.providerIndex];
  if (template === undefined) {throw new Error('bench.providerIndex 超出 llmProviders 范围');}
  // The platform fixes the wire dialect. Only capability declarations are inherited.
  const supportsVision = bench.supportsVision ?? template.supportsVision;
  const remainingWorkMs = (): number => Math.max(0, Math.floor(bench.budgetMs - bench.finalizeReserveMs - (performance.now() - started)));
  const signal = AbortSignal.timeout(remainingWorkMs());
  const model = await resolveModel(cfg, request, template.model, signal, clean);
  const provider = createLLMProvider({
    ...template, type: 'openai-chat', baseUrl: request.baseUrl, model, apiKey: request.key,
    supportsVision, supportsTools: bench.supportsTools ?? template.supportsTools,
  });
  const runtime = await buildRuntime(cfg, {
    llm: provider, root: workdir, profile: request.profile ?? bench.profile,
    toolTimeoutCapMs: bench.toolCapMs, remainingWorkMs,
  });
  const before = await snapshotFiles(workdir);
  const result = await runAndRecord(runtime, request.text, createSilentViewer(), undefined, signal,
    promptContent(request.text, supportsVision));
  const history = runtime.session.getHistory();
  const tracePath = join(workdir, TRACE_FILE_NAME);
  const trace = exportTraceLines(history, request.text, result.usage, clean).map((line) => JSON.stringify(line)).join('\n') + '\n';
  await writeFile(tracePath, trace, 'utf8');
  const { outputs, omitted } = await collectOutputs(workdir, before, secrets);
  const answer = clean(pickAnswer(result, history) + (omitted > 0 ? `\n\n产物仅提交最新 30 项，另省略 ${omitted} 项。` : ''));
  // Escaping angle brackets prevents model text from terminating the framing early.
  const json = JSON.stringify({ answer, outputs, trace: tracePath, ...(result.usage !== undefined ? { usage: result.usage } : {}) })
    .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  const block = `${RESULT_OPEN}\n${json}\n${RESULT_CLOSE}`;
  if (bench.persist) {
    const wait = Math.min(5_000, Math.max(0, Math.floor(bench.budgetMs - (performance.now() - started))));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (wait === 0) {throw new Error('收尾预算已用尽');}
      await Promise.race([
        mirrorRun(projectRoot(), bench.persistDir, trace, `${block}\n`, {
          startedAt, durationMs: Math.round(performance.now() - started), host: clean(url.hostname), model: clean(model),
          finishReason: result.finishReason, turns: result.turns, toolCalls: result.toolCallsCount,
          outputCount: outputs.length, omittedOutputs: omitted,
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
        }),
        new Promise<never>((_, reject) => {timer = setTimeout(() => reject(new Error('镜像等待超时')), wait);}),
      ]);
    } catch {diag('bench', '本地镜像未完成，不影响交卷');}
    finally {clearTimeout(timer);}
  }
  writeAnswerSync(block);
  process.exit(0);
}

/** The shared response cache keeps its configured path; only run state is isolated. */
export function benchScopedConfig(config: ResolvedConfig, workdir: string): ResolvedConfig {
  return { ...config, traceDir: join(workdir, 'traces'), traceAutoTitle: false, cache: { ...config.cache, readOnly: true } };
}

async function resolveModel(cfg: ResolvedConfig, request: BenchRequest, fallback: string, signal: AbortSignal,
  clean: (text: string) => string): Promise<string> {
  if (cfg.bench.model !== undefined) {return cfg.bench.model;}
  if (signal.aborted) {return fallback;}
  const probe = await probeModels({ baseUrl: request.baseUrl, apiKey: request.key, signal });
  const first = probe.names?.[0];
  if (first !== undefined) {
    diag('bench', `模型取自 /models：${clean(first)}`);
    return first;
  }
  diag('bench', `模型清单不可用，回退配置：${clean(fallback)}`);
  return fallback;
}

function pickAnswer(result: AgentRunResult, history: readonly Message[]): string {
  if (result.text !== '') {return result.text;}
  for (const message of [...history].reverse()) {
    if (message.role !== 'assistant') {continue;}
    const text = extractText(message).trim();
    if (text !== '') {return text;}
  }
  return `运行未产出答案（${result.finishReason}）`;
}

/** Do not print provider errors that may echo request credentials. */
export function reportBenchFailure(error: unknown, key: string): void {
  writeError(redact(`bench 运行失败：${error instanceof Error ? error.message : String(error)}`, secretValues([key])));
}
