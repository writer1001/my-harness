import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import type { Message } from '../types/index.js';
import type { TodoItem } from '../implementations/tools/agent/todo-write-tool.js';
import type { TraceCompactRecord, TraceMetaRecord, TraceRecord, TraceRunRecord } from './recorder.js';
import { COMPACT_EVENT } from './recorder.js';
import { diag } from '../utils/logger.js';
import { compactionStart, createSummaryMessage } from '../implementations/session/index.js';

export interface TraceListEntry {
  readonly sessionId: string;
  readonly title: string;
  readonly filePath: string;
  readonly userMessages: number;
  readonly modifiedAt: string;
  /** 子代理会话的父 id（非子会话为 undefined）：列表据此标记，并提醒删除不影响父会话。 */
  readonly parentSession?: string;
  /**
   * 本次读取被跳过而不入历史的行数（仅在 > 0 时出现）。
   * 它是"续跑后对话变短"的唯一客观线索，不报出来就只能猜。
   */
  readonly droppedLines?: number;
  /**
   * 仅 `listTraces(..., { withRecords: true })` 时带着本文件的已解析记录。
   * 让需要 run 元数据的消费者（面板首屏）复用同一次读与解析，不必再 `readTraceFile` 一遍；
   * 不是缓存、不是索引——条目只活在这一次调用的返回值里，下个请求照旧全量重读。
   */
  readonly records?: readonly TraceRecord[];
}

export interface ListTracesOptions {
  readonly withRecords?: boolean;
}

export interface TraceReadResult {
  readonly records: readonly TraceRecord[];
  /** JSON 本身就坏的行数（写了一半、被截断）。 */
  readonly malformed: number;
  /** 能解析但不是合法记录的行数（缺 type、类型未知、必填字段不全）。 */
  readonly invalid: number;
}

/**
 * 读 trace 文件并**报告丢弃了多少行**。
 *
 * 坏行照旧跳过（一行坏不该毒掉整份历史），但从此前无处得知：静默丢弃等于
 * "历史局部损坏"永远无人知晓——续跑会莫名其妙地少一段对话，而现场看上去完全正常。
 * 这里把计数交出去，由呈现层（终端体检表、面板）说给用户，reader 自己不写 stdout。
 */
export async function readTraceRecords(path: string): Promise<TraceReadResult> {
  const raw = await readFile(path, 'utf8');
  const records: TraceRecord[] = [];
  let malformed = 0;
  let invalid = 0;
  for (const line of raw.split('\n')) {
    if (line.trim() === '') {continue;}
    const parsed = parseTraceLine(line);
    if (parsed.kind === 'ok') {records.push(parsed.record); continue;}
    if (parsed.kind === 'malformed') {malformed += 1;} else {invalid += 1;}
  }
  return { records, malformed, invalid };
}

/** 只要记录、不关心损坏计数的调用方用的简写。 */
export async function readTraceFile(path: string): Promise<readonly TraceRecord[]> {
  return (await readTraceRecords(path)).records;
}

export async function listTraces(outputDir = 'traces', options: ListTracesOptions = {}): Promise<readonly TraceListEntry[]> {
  const dir = resolve(outputDir);
  let names: string[];
  try {names = await readdir(dir);}
  catch {return [];}

  const entries: TraceListEntry[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.jsonl')) {continue;}
    const filePath = resolve(dir, name);
    try {
      const { records, malformed, invalid } = await readTraceRecords(filePath);
      const dropped = malformed + invalid;
      if (records.length === 0) {
        // 整份日志都不可用时仍不进列表（无历史可续），但要说出来：否则"会话凭空消失"与"从没见过"同形。
        if (dropped > 0) {diag('trace', `${name} 的 ${dropped} 行全部解析失败（坏行 ${malformed} · 形状不合 ${invalid}）`);}
        continue;
      }
      const userMessages = records.reduce(
        (count, r) => count + (r.type === 'context' ? 1 : r.type === 'run' ? r.messages.filter((m) => m.role === 'user').length : 0),
        0,
      );
      const info = await stat(filePath);
      const parent = latestParent(records);
      entries.push({
        sessionId: name.slice(0, -('.jsonl'.length)),
        // 标题取最后一条 meta（default→auto→manual 的覆盖链），无 meta 回退 sessionId。
        title: latestTitle(records) ?? name.slice(0, -('.jsonl'.length)),
        filePath,
        userMessages,
        modifiedAt: info.mtime.toISOString(),
        ...(parent !== undefined ? { parentSession: parent } : {}),
        ...(dropped > 0 ? { droppedLines: dropped } : {}),
        ...(options.withRecords ? { records } : {}),
      });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      diag('trace', `读取 ${name} 失败：${reason}`);
    }
  }
  return entries;
}

/** 会话标题：最后一条 meta 事件的 title；没有 meta 返回 undefined。 */
export function latestTitle(records: readonly TraceRecord[]): string | undefined {
  let title: string | undefined;
  for (const record of records) {
    if (record.type === 'meta') {title = record.title;}
  }
  return title;
}

/** 子代理归属：最后一条带 parent 的 meta（改名追加新 meta 不应丢掉父指针）。 */
export function latestParent(records: readonly TraceRecord[]): string | undefined {
  let parent: string | undefined;
  for (const record of records) {
    if (record.type === 'meta' && record.parent !== undefined) {parent = record.parent;}
  }
  return parent;
}

/**
 * 把用户给的三种形态——文件路径、会话 ID、标题——统一解析成会话 ID。
 * 优先级固定，避免歧义：
 *   ① .jsonl 结尾 → 视为路径，取文件名（去后缀）；
 *   ② 存在同名 <outputDir>/<x>.jsonl → 视为会话 ID；
 *   ③ 否则按标题匹配，唯一命中才返回（多命中返回歧义标记，由调用方报告）。
 * 返回 null = 未找到；返回 { ambiguous: true } = 标题歧义。
 */
export type TraceTarget
  = { readonly kind: 'id'; readonly sessionId: string; readonly filePath: string }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly string[] }
  | null;

export async function resolveTraceTarget(target: string, outputDir = 'traces'): Promise<TraceTarget> {
  if (target.endsWith('.jsonl')) {
    const filePath = resolveTracePath(target, outputDir);
    return { kind: 'id', sessionId: basename(filePath, '.jsonl'), filePath };
  }
  const byId = resolveTracePath(target, outputDir);
  try {
    await stat(byId);
    return { kind: 'id', sessionId: target, filePath: byId };
  } catch {/* 不是 ID，继续按标题找 */}

  const entries = await listTraces(outputDir);
  const hits = entries.filter((entry) => entry.title === target);
  if (hits.length === 1) {
    const only = hits[0];
    if (only !== undefined) {return { kind: 'id', sessionId: only.sessionId, filePath: only.filePath };}
  }
  if (hits.length > 1) {return { kind: 'ambiguous', candidates: hits.map((h) => h.sessionId) };}
  return null;
}

/** 重放整份日志得到窗口历史：run/context 追加、compact 用摘要替换旧消息、meta 不参与消息。 */
export function replayHistory(records: readonly TraceRecord[]): Message[] {
  const history: Message[] = [];
  for (const record of records) {
    if (record.type === 'run') {
      history.push(...record.messages);
    } else if (record.type === 'context') {
      history.push(record.message);
    } else if (record.type === COMPACT_EVENT) {
      const recent = history.slice(compactionStart(history, record.keepRecent));
      history.splice(0);
      history.push(createSummaryMessage(record.summary), ...recent);
    }
    // meta：只是标题声明，不进窗口。
  }
  return history;
}

/** 取最后一条 run 事件的 profileName。 */
export function lastRunProfile(records: readonly TraceRecord[]): string | undefined {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    if (record !== undefined && record.type === 'run') {
      return record.profileName;
    }
  }
  return undefined;
}

/** 提取全部 assistant 消息（跳 compact/meta，供 replay 测试）。 */
export function extractAssistantTurns(records: readonly TraceRecord[]): Message[] {
  const turns: Message[] = [];
  for (const record of records) {
    if (record.type === 'run') {
      for (const message of record.messages) {
        if (message.role === 'assistant') {turns.push(message);}
      }
    }
  }
  return turns;
}

/** 会话 ID 或文件路径进，trace 文件路径出。 */
export function resolveTracePath(sessionID: string, outputDir = 'traces'): string {
  if (sessionID.endsWith('.jsonl')) {
    return resolve(sessionID);
  }
  return resolve(outputDir, `${sessionID}.jsonl`);
}

/** 读 todo 清单（continue 恢复用）；不存在返回 undefined。 */
export async function readTodos(outputDir: string, sessionId: string): Promise<readonly TodoItem[] | undefined> {
  try {
    const raw = await readFile(resolve(outputDir, 'todo', `${sessionId}.todo.json`), 'utf8');
    return JSON.parse(raw) as TodoItem[];
  } catch {
    return undefined;
  }
}

/**
 * 单行 → 解析结果：`ok` 带记录，`malformed` 指 JSON 都读不出来，`invalid` 指能读但不是合法记录。
 * 后两者都跳过——宁缺勿错，坏行不该污染整份历史（旧版本回填逻辑已移除，不向后兼容）。
 * 区分两类是为了让体检表说清"写坏了"与"版本不兼容"：处置手段完全不同。
 */
type LineParse
  = { readonly kind: 'ok'; readonly record: TraceRecord }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'invalid' };

// 注入只接受人工文本，损坏记录不能被重放为 system 或工具消息。
const contextRecordSchema = z.object({
  type: z.literal('context'), sessionId: z.string().min(1), at: z.iso.datetime(),
  source: z.enum(['cli-inject', 'repl-inject']),
  message: z.object({
    id: z.string().min(1), role: z.literal('user'), createdAt: z.number(),
    content: z.tuple([z.object({ type: z.literal('text'), text: z.string().trim().min(1) })]),
    metadata: z.object({ kind: z.literal('context') }),
  }),
});

function parseTraceLine(line: string): LineParse {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { kind: 'malformed' }; // 写了一半的坏行
  }
  if (typeof raw !== 'object' || raw === null || !('type' in raw)) {return { kind: 'invalid' };}
  const record = raw as Record<string, unknown>;
  const shape = (ok: boolean, out: TraceRecord): LineParse => (ok ? { kind: 'ok', record: out } : { kind: 'invalid' });
  switch (record['type']) {
    case 'meta':
      return shape(typeof record['title'] === 'string' && typeof record['sessionId'] === 'string', record as unknown as TraceRecord);
    case 'run':
      return shape(Array.isArray(record['messages']) && typeof record['sessionId'] === 'string', record as unknown as TraceRecord);
    case 'context': {
      const parsed = contextRecordSchema.safeParse(record);
      return parsed.success ? { kind: 'ok', record: parsed.data } : { kind: 'invalid' };
    }
    case COMPACT_EVENT:
      return shape(typeof record['summary'] === 'string' && typeof record['keepRecent'] === 'number', record as unknown as TraceRecord);
    default:
      return { kind: 'invalid' };
  }
}
