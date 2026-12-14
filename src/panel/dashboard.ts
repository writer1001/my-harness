/**
 * dashboard.ts —— 工作台与能力页的数据：全局统计、角色视图
 *
 * 统计读 listTraces 的既有出口，治理委托 src/governance，角色读 profiles——
 * 不为展示新造第二套口径，也不为删除范围另写一份规则。
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseJsonc } from '../utils/jsonc.js';
import { ResponseCache } from '../implementations/cache/index.js';
import { readManifest } from '../implementations/tools/support/manifest.js';
import { listTraces } from '../trace/reader.js';
import { type TraceRunRecord } from '../trace/recorder.js';
import { mergeUsage } from '../utils/usage.js';
import { auditArtifacts, auditTraces, DEFAULT_KEEP_DAYS, type ExpiredSession, type StraySidecar, type UnlistedArtifact } from '../governance/audit.js';
import { applyArtifactAudit, applyTraceAudit } from '../governance/apply.js';
import type { TokenUsage } from '../types/index.js';
import type { PanelContext } from './context.js';
import type { SessionSummary } from './sessions.js';

/** 首页仪表盘的聚合口径：一次 listTraces(withRecords) 算完，不另起第二套统计。 */
export interface OverviewStats {
  readonly sessions: number;
  readonly runs: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly usage?: TokenUsage;
  readonly artifacts: number;
  readonly artifactBytes: number;
  readonly cacheEntries: number;
  readonly cacheBytes: number;
  readonly recent: readonly SessionSummary[];
}

export async function overviewStats(ctx: PanelContext): Promise<OverviewStats> {
  const entries = await listTraces(ctx.traceDir, { withRecords: true });
  let runs = 0;
  let turns = 0;
  let toolCalls = 0;
  let usage: TokenUsage | undefined;
  const summaries: SessionSummary[] = [];
  for (const entry of entries) {
    const records = entry.records ?? [];
    const rs = records.filter((r): r is TraceRunRecord => r.type === 'run');
    let sessionUsage: TokenUsage | undefined;
    let sessionTurns = 0;
    let sessionCalls = 0;
    let profile = '';
    for (const run of rs) {
      runs += 1;
      sessionTurns += run.turns;
      sessionCalls += run.toolCallsCount ?? 0;
      profile = run.profileName;
      if (run.usage !== undefined) {sessionUsage = mergeUsage(sessionUsage, run.usage);}
    }
    turns += sessionTurns;
    toolCalls += sessionCalls;
    if (sessionUsage !== undefined) {usage = mergeUsage(usage, sessionUsage);}
    summaries.push({
      sessionId: entry.sessionId, title: entry.title, profile,
      status: rs.at(-1)?.finishReason ?? '', runs: rs.length, turns: sessionTurns, toolCalls: sessionCalls,
      modifiedAt: entry.modifiedAt,
      ...(sessionUsage !== undefined ? { usage: sessionUsage } : {}),
      ...(entry.parentSession !== undefined ? { parentSession: entry.parentSession } : {}),
    });
  }
  const listed = await readManifest(ctx.root);
  let artifacts = 0;
  let artifactBytes = 0;
  for (const row of listed) {
    const info = await stat(resolve(ctx.root, row.path)).catch(() => undefined);
    if (info === undefined) {continue;}
    artifacts += 1;
    artifactBytes += info.size;
  }
  const cacheStats = await new ResponseCache(ctx.cache).stats();
  return {
    sessions: entries.length, runs, turns, toolCalls,
    ...(usage !== undefined ? { usage } : {}),
    artifacts, artifactBytes, cacheEntries: cacheStats.entries, cacheBytes: cacheStats.bytes,
    recent: summaries.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, 6),
  };
}

/**
 * 治理页：判定住在 governance/audit.ts，删除住在 governance/apply.ts，
 * 与 `dsh prune` 共用同一份实现——面板只做呈现。
 *
 * 这里曾有第二份独立实现，其中侧车名切片写成 `slice(0, -'.todo.json.length')`
 * （`.length` 误入引号，求值成 NaN），使"在册会话"判定恒假，`0=全清` 会删掉
 * 正在使用的会话清单。教训：删除范围规则重复一遍，就给了它漂移的机会。
 */
export interface GovernancePreview {
  readonly keepDays: number;
  readonly expired: readonly ExpiredSession[];
  readonly straySidecars: readonly StraySidecar[];
  readonly unlisted: readonly UnlistedArtifact[];
  readonly ghosts: number;
  readonly totalBytes: number;
}

export async function governancePreview(ctx: PanelContext, keepDays = DEFAULT_KEEP_DAYS): Promise<GovernancePreview> {
  const traces = await auditTraces(ctx.traceDir, keepDays, Date.now());
  const artifacts = await auditArtifacts(ctx.root);
  return {
    keepDays,
    expired: traces.expired,
    straySidecars: traces.straySidecars,
    unlisted: artifacts.unlisted,
    ghosts: artifacts.ghosts,
    totalBytes: traces.bytes + artifacts.bytes,
  };
}

/** 治理执行：只删会话记录/todo 侧车与未入账产物；幽灵行只报告，永不销账（同 CLI 纪律）。 */
export async function applyGovernance(
  ctx: PanelContext, preview: GovernancePreview, scope: 'traces' | 'orphans',
): Promise<number> {
  return scope === 'traces'
    ? await applyTraceAudit(ctx.traceDir, preview)
    : await applyArtifactAudit(ctx.root, preview);
}

/** 角色能力视图：系统提示词摘要 + 工具清单，让面板把项目能力展示完整。 */
export interface ProfileView {
  readonly name: string;
  readonly summary: string;
  readonly tools: readonly string[];
  readonly maxTurns?: number;
  readonly maxChars?: number;
}

export async function profilesView(ctx: PanelContext): Promise<readonly ProfileView[]> {
  let names: string[] = [];
  const dir = resolve(ctx.root, ctx.presetDir ?? 'profiles');
  try {
    names = (await readdir(dir))
      .filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length)).sort();
  } catch {return [];}
  const out: ProfileView[] = [];
  for (const name of names) {
    let doc: Record<string, unknown> = {};
    try {
      const parsed: unknown = parseJsonc(await readFile(join(dir, `${name}.json`), 'utf8'));
      if (typeof parsed === 'object' && parsed !== null) {doc = parsed as Record<string, unknown>;}
    } catch {continue;}
    const tools = Array.isArray(doc['tools'])
      ? doc['tools'].map((t) => typeof t === 'string' ? t : (typeof t === 'object' && t !== null && 'name' in t ? String((t as Record<string, unknown>)['name']) : '')).filter((t) => t !== '')
      : [];
    const prompt = typeof doc['systemPrompt'] === 'string' ? doc['systemPrompt'].replace(/\s+/g, ' ').trim() : '';
    const context = typeof doc['context'] === 'object' && doc['context'] !== null ? doc['context'] as Record<string, unknown> : {};
    out.push({
      name, summary: prompt.slice(0, 180) + (prompt.length > 180 ? '…' : ''), tools,
      ...(typeof doc['maxTurns'] === 'number' ? { maxTurns: doc['maxTurns'] } : {}),
      ...(typeof context['maxChars'] === 'number' ? { maxChars: context['maxChars'] } : {}),
    });
  }
  return out;
}
