/**
 * sessions.ts —— 会话面：列表、时间线、改名删除、任务清单、导出
 *
 * 与命令行严格等价：改名删除走 TraceRecorder 同一批函数，落到磁盘上的字节与 `dsh trace` 一致。
 * 时间线把 assistant 的调用与其 tool 结果合成"药丸"挂在调用下，指标口径取自 observability。
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { formatToolLabel } from '../cli/turn-view.js';
import { latestTitle, listTraces, readTraceFile, readTodos } from '../trace/reader.js';
import { COMPACT_EVENT, TraceRecorder, type TraceRunRecord } from '../trace/recorder.js';
import { cleanTitle, TITLE_MAX_WIDTH } from '../app/title.js';
import { extractText } from '../core/agent-loop/index.js';
import { mergeUsage } from '../utils/usage.js';
import { reviewContext, type ContextReview } from '../observability/context-review.js';
import { displayWidth } from '../utils/display.js';
import { renderMarkdown } from './sanitize.js';
import type { TokenUsage } from '../types/index.js';
import { readTraceFileSafe, sessionTracePath, type PanelContext } from './context.js';
import { paginate, type PageQuery, type Paged } from './paging.js';

export interface SessionSummary {
  readonly sessionId: string;
  readonly title: string;
  readonly profile: string;
  readonly status: string;          // 末次 run 的 finishReason（''=无 run）
  readonly runs: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly usage?: TokenUsage;
  readonly modifiedAt: string;
  /** 子代理会话的父 id：列表里标记来源并可回跳（非子会话缺席）。 */
  readonly parentSession?: string;
}

/** 会话查询：q（标题/提问/最终回复）+ status/profile 精确筛 + 分页；先全量后筛（自用规模）。 */
export type SessionSort = 'recent' | 'tokens' | 'turns' | 'calls';

export async function querySessions(
  ctx: PanelContext, query: PageQuery & {
    status?: string | undefined; profile?: string | undefined; sort?: SessionSort | undefined;
  },
): Promise<Paged<SessionSummary>> {
  // withRecords：listTraces 已经逐行解析过每个文件，这里直接复用，首屏不再二次全量读。
  // 仍是"每次请求全量重读、不建索引不做进程内缓存"的既定规模取向，只是不重复劳动。
  const entries = await listTraces(ctx.traceDir, { withRecords: true });
  const needle = query.q?.trim().toLowerCase() ?? '';
  const all: SessionSummary[] = [];
  const matched: SessionSummary[] = [];
  for (const entry of entries) {
    const records = entry.records ?? await readTraceFile(entry.filePath);
    const runs = records.filter((r): r is TraceRunRecord => r.type === 'run');
    let usage: TokenUsage | undefined;
    let turns = 0;
    let toolCalls = 0;
    let profile = '';
    for (const run of runs) {
      usage = mergeUsage(usage, run.usage);
      turns += run.turns;
      toolCalls += run.toolCallsCount ?? 0;
      profile = run.profileName;
    }
    const summary: SessionSummary = {
      sessionId: entry.sessionId,
      title: entry.title,
      profile,
      status: runs.at(-1)?.finishReason ?? '',
      runs: runs.length,
      turns,
      toolCalls,
      ...(usage !== undefined ? { usage } : {}),
      modifiedAt: entry.modifiedAt,
      ...(entry.parentSession !== undefined ? { parentSession: entry.parentSession } : {}),
    };
    all.push(summary);   // facets 取自**未过滤全集**；只往 matched 塞会让下拉永远空
    if (query.status !== undefined && query.status !== '' && summary.status !== query.status) {continue;}
    if (query.profile !== undefined && query.profile !== '' && summary.profile !== query.profile) {continue;}
    if (needle !== '' && !matchesQuery(summary, runs, needle)) {continue;}
    matched.push(summary);
  }
  const facets = {
    statuses: [...new Set(all.map((s) => s.status).filter((x) => x !== ''))].sort(),
    profiles: [...new Set(all.map((s) => s.profile).filter((x) => x !== ''))].sort(),
  };
  const by: Readonly<Record<SessionSort, (a: SessionSummary, b: SessionSummary) => number>> = {
    recent: (a, b) => b.modifiedAt.localeCompare(a.modifiedAt),
    tokens: (a, b) => (b.usage?.totalTokens ?? 0) - (a.usage?.totalTokens ?? 0),
    turns: (a, b) => b.turns - a.turns,
    calls: (a, b) => b.toolCalls - a.toolCalls,
  };
  return { ...paginate(matched.sort(by[query.sort ?? 'recent'] ?? by.recent), query, 20), facets };
}

function matchesQuery(summary: SessionSummary, runs: readonly TraceRunRecord[], needle: string): boolean {
  if (summary.title.toLowerCase().includes(needle)) {return true;}
  for (const run of runs) {
    if (run.input.toLowerCase().includes(needle)) {return true;}
    for (const message of run.messages) {
      if (message.role === 'assistant' && extractText(message).toLowerCase().includes(needle)) {return true;}
    }
  }
  return false;
}

export interface ToolPill {
  readonly callId: string;
  readonly name: string;
  readonly label: string;      // 参数摘要（与 CLI 播报同源：formatToolLabel）
  toolIndex: number;           // 结果消息的全局下标（懒加载路由用；构造期回填）
  chars: number;               // 结果体量（字符数，构造期回填；度量名如实反映量的本体）
  readonly folded: boolean;    // run 水位：模型当时看到的是 stub 而非全文
}

export type TimelineItem =
  | { readonly kind: 'run-head'; readonly startedAt: string; readonly input: string; readonly turns: number; readonly finishReason: string; readonly toolCalls: number; readonly usage?: TokenUsage }
  | { readonly kind: 'user'; readonly index: number; readonly text: string }
  | { readonly kind: 'assistant'; readonly index: number; readonly html?: string; readonly pills: readonly ToolPill[] }
  | { readonly kind: 'compact'; readonly summary: string; readonly startMessageId: string }
  | { readonly kind: 'fold-note'; readonly index: number; readonly text: string; readonly label: string; readonly chars: number };

export interface Timeline {
  readonly sessionId: string;
  readonly title: string;
  readonly items: readonly TimelineItem[];
  /** 离线上下文体检：与 `dsh trace review` 共用 observability 的口径，不在面板另算一遍。 */
  readonly review: ContextReview;
}

/** 会话时间线：文件不存在返回 null。assistant 的调用与其 tool 结果合成"药丸"挂在调用下。 */
export async function timeline(ctx: PanelContext, sessionId: string): Promise<Timeline | null> {
  const read = await readTraceFileSafe(ctx, sessionId);
  if (read === null) {return null;}
  const records = read.records;
  // 标题规则（最后一条 meta 生效）住在 trace/reader，面板不再重述一遍
  const title = latestTitle(records) ?? sessionId;
  const items: TimelineItem[] = [];
  let index = 0;                      // run/context 消息摊平后的全局下标（懒加载定位键）
  // callId → 药丸对象本身：结果回来原地回填，省掉"回头扫 items 找那条 assistant"的二次查找
  const pending = new Map<string, ToolPill>();
  let foldedSet = new Set<string>();
  for (const record of records) {
    if (record.type === 'meta') {continue;}
    if (record.type === COMPACT_EVENT) {items.push({ kind: 'compact', summary: record.summary, startMessageId: record.startMessageId}); continue;}
    if (record.type === 'context') {
      items.push({ kind: 'user', index, text: `[注入·${record.source}] ${extractText(record.message)}` });
      index += 1;
      continue;
    }
    foldedSet = new Set(record.folded ?? []);
    items.push({
      kind: 'run-head', startedAt: record.startedAt, input: record.input,
      turns: record.turns, finishReason: record.finishReason, toolCalls: record.toolCallsCount ?? 0,
      ...(record.usage !== undefined ? { usage: record.usage } : {}),
    });
    for (const message of record.messages) {
      const at = index;
      index += 1;
      if (message.role === 'user') {items.push({ kind: 'user', index: at, text: extractText(message) }); continue;}
      if (message.role === 'assistant') {
        const pills: ToolPill[] = [];
        for (const call of message.toolCalls ?? []) {
          const pill: ToolPill = {
            callId: call.id, name: call.name, label: formatToolLabel(call.name, call.arguments),
            toolIndex: -1, chars: 0, folded: foldedSet.has(call.id),
          };
          pending.set(call.id, pill);
          pills.push(pill);
        }
        const text = extractText(message);
        items.push({
          kind: 'assistant', index: at,
          ...(text !== '' ? { html: renderMarkdown(text) } : {}),
          pills,
        });
        continue;
      }
      if (message.role === 'system') { continue; }
      // tool：回填到发起它的那条 assistant 药丸（pending 里存的就是对象本身，O(1) 定位）
      const callId = message.toolCallId ?? '';
      const pill = pending.get(callId);
      const part = message.content.find((p) => p.type === 'tool_result');
      const chars = part?.type === 'tool_result' ? part.content.length : 0;
      if (pill !== undefined) {
        pill.toolIndex = at;
        pill.chars = chars;
      } else {
        // 找不到调用记录（异常数据）：独立展示，避免内容凭空消失
        items.push({ kind: 'fold-note', index: at, text: part?.type === 'tool_result' ? part.content.slice(0, 40) : '', label: 'tool', chars });
      }
    }
  }
  return { sessionId, title, items, review: reviewContext(records, { dropped: { malformed: read.malformed, invalid: read.invalid } }) };
}

/** 懒加载片段：按全局消息下标取正文（head>0 截断并标注总量）。 */
export async function messageSegment(
  ctx: PanelContext, sessionId: string, index: number, head: number,
): Promise<{ text: string; total: number; truncated: boolean; role: string } | null> {
  const read = await readTraceFileSafe(ctx, sessionId);
  if (read === null) {return null;}
  const records = read.records;
  let cursor = 0;
  for (const record of records) {
    if (record.type !== 'run' && record.type !== 'context') {continue;}
    for (const message of record.type === 'context' ? [record.message] : record.messages) {
      if (cursor === index) {
        const part = message.content.find((p) => p.type === 'tool_result');
        const raw = part?.type === 'tool_result' ? part.content : extractText(message);
        const text = head > 0 ? raw.slice(0, head) : raw;
        return { text, total: raw.length, truncated: text.length < raw.length, role: message.role };
      }
      cursor += 1;
    }
  }
  return null;
}

export async function renameSession(ctx: PanelContext, sessionId: string, rawTitle: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (sessionTracePath(ctx, sessionId) === undefined) {return { ok: false, error: '会话不存在' };}
  const title = cleanTitle(rawTitle);
  if (title === undefined) {return { ok: false, error: '标题不能为空' };}
  if (displayWidth(title) > TITLE_MAX_WIDTH) {return { ok: false, error: `标题超出显示宽 ${TITLE_MAX_WIDTH} 列` };}
  await new TraceRecorder({ outputDir: ctx.traceDir }).appendTitle(sessionId, title, 'manual');
  return { ok: true };
}

export async function removeSession(ctx: PanelContext, sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const target = sessionTracePath(ctx, sessionId);
  if (target === undefined) {return { ok: false, error: '会话不存在' };}
  try {
    await stat(target);
  } catch {
    return { ok: false, error: '会话不存在' };
  }
  await new TraceRecorder({ outputDir: ctx.traceDir }).removeTrace(sessionId);
  return { ok: true };
}

export interface TodoRow {
  readonly sessionId: string;
  readonly title: string;
  readonly todos: readonly { content: string; status: string }[];
}

export async function todoRows(ctx: PanelContext): Promise<readonly TodoRow[]> {
  let names: string[];
  try {names = await readdir(join(ctx.traceDir, 'todo'));}
  catch {return [];}
  const out: TodoRow[] = [];
  for (const name of names) {
    if (!name.endsWith('.todo.json')) {continue;}
    const sessionId = name.slice(0, -('.todo.json'.length));
    const todos = await readTodos(ctx.traceDir, sessionId) ?? [];
    if (todos.length === 0) {continue;} // 不变式：空清单不落盘；历史残留的 `[]` 文件直接跳过
    const read = await readTraceFileSafe(ctx, sessionId);
    out.push({ sessionId, title: latestTitle(read?.records ?? []) ?? sessionId, todos });
  }
  return out;
}

/** 会话导出：从原始 trace 渲染成 Markdown，与页面呈现同语义，不把渲染后的 HTML 倒灌回文件。 */
export async function sessionMarkdown(ctx: PanelContext, sessionId: string): Promise<string | undefined> {
  const target = sessionTracePath(ctx, sessionId);
  if (target === undefined) {return undefined;}
  const records = await readTraceFile(target).catch(() => undefined);
  if (records === undefined || records.length === 0) {return undefined;}
  let title = sessionId;
  for (const record of records) {if (record.type === 'meta' && record.kind === 'title') {title = record.title;}}
  const lines: string[] = [`# ${title}`, '', `> 会话 ID：\`${sessionId}\`　·　由 dsh 导出`, ''];
  let n = 0;
  for (const record of records) {
    if (record.type === 'context') {
      lines.push(`**上下文注入（${record.source}）**：${extractText(record.message)}`, '');
      continue;
    }
    if (record.type !== 'run') {continue;}
    n += 1;
    const when = record.startedAt.replace('T', ' ').slice(0, 16);
    lines.push(`## 第 ${n} 轮 · ${when} · ${record.finishReason}`, '', `**提问**：${record.input}`, '');
    for (const message of record.messages) {
      if (message.role === 'user') {continue;}
      const parts: string[] = [];
      for (const part of message.content) {
        if (part.type === 'text' && part.text.trim() !== '') {parts.push(extractText({ ...message, content: [part] }));}
        else if (part.type === 'tool_result') {parts.push(`- 工具结果：${part.content.slice(0, 120)}`);}
      }
      // 工具调用在消息顶层字段，不在 content part 里（content 里的 tool_calls 变体从未被创建）。
      for (const call of message.toolCalls ?? []) {
        parts.push(`- 工具调用 \`${call.name}\` ${JSON.stringify(call.arguments)}`);
      }
      if (parts.length > 0) {lines.push(...parts, '');}
    }
  }
  return lines.join('\n');
}
