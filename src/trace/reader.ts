import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import type { Message } from '../types/index.js';
import type { TodoItem } from '../implementations/tools/agent/todo-write-tool.js';
import type { TraceCompactRecord, TraceMetaRecord, TraceRecord, TraceRunRecord } from './recorder.js';
import { COMPACT_EVENT } from './recorder.js';
import { diag } from '../utils/logger.js';
import { createSummaryMessage } from '../implementations/session/index.js';

/** 缺省 trace 目录（相对项目根）：reader 的缺省参数与 CLI 子命令共用同一名字，避免两处各写 'traces'。 */
export const DEFAULT_TRACE_DIR = 'traces';

export interface TraceListEntry {
  readonly sessionId: string;
  readonly title: string;
  readonly filePath: string;
  readonly userMessages: number;
  readonly modifiedAt: string;
  /** 子代理会话的父 id：列表据此标记，并提醒删除不影响父会话。 */
  readonly parentSession?: string;
  /** 本次读取被跳过而不入历史的行数（仅在 > 0 时出现）。*/
  readonly droppedLines?: number;
  /** 让需要元数据的消费者复用同一次读与解析，不当缓存，下个请求全量重读。*/
  readonly records?: readonly TraceRecord[];
}

export interface ListTracesOptions {
  readonly withRecords?: boolean;
  readonly includeSub?: boolean;
}

export interface TraceReadResult {
  readonly records: readonly TraceRecord[];
  /** JSON 本身就坏的行数（写了一半、被截断）。 */
  readonly malformed: number;
  /** 能解析但不是合法记录的行数（缺 type、类型未知、必填字段不全）。 */
  readonly invalid: number;
}

/** 读 trace 文件并**报告丢弃了多少行**。坏行照旧跳过，把计数交出，由呈现层说给用户。*/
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

/** 只要记录、不关心损坏计数。 */
export async function readTraceFile(path: string): Promise<readonly TraceRecord[]> {
  return (await readTraceRecords(path)).records;
}

/** 返回所有 trace 的完整信息。默认不含子会话，需要 includeSub=true。 */
export async function listTraces(outputDir = DEFAULT_TRACE_DIR, options: ListTracesOptions = {}): Promise<readonly TraceListEntry[]> {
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
      const parent = latestParent(records);
      // 默认子会话不进列表。
      if (parent !== undefined && options.includeSub !== true) {continue;}
      const dropped = malformed + invalid;
      if (records.length === 0) {
        // 整份日志都不可用时不进列表，但要说出来：否则"会话凭空消失"与"从没见过"同形。
        if (dropped > 0) {diag('trace', `${name} 的 ${dropped} 行全部解析失败（坏行 ${malformed} · 形状不合 ${invalid}）`);}
        continue;
      }
      const userMessages = records.reduce(
        (count, r) => count + (r.type === 'context' ? 1 : r.type === 'run' ? r.messages.filter((m) => m.role === 'user').length : 0),
        0,
      );
      const info = await stat(filePath);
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

/** 会话标题：最后一条 kind='title' 的 meta 事件的 title；没有则返回 undefined。 */
export function latestTitle(records: readonly TraceRecord[]): string | undefined {
  let title: string | undefined;
  for (const record of records) {
    if (record.type === 'meta' && record.kind === 'title') {title = record.title;}
  }
  return title;
}

/** 子代理归属：最后一条 kind='title' 且带 parent 的 meta。 */
export function latestParent(records: readonly TraceRecord[]): string | undefined {
  let parent: string | undefined;
  for (const record of records) {
    if (record.type === 'meta' && record.kind === 'title' && record.parent !== undefined) {parent = record.parent;}
  }
  return parent;
}

/** 会话状态：最后一条 kind='status' 的 meta 的 status；没有则返回 undefined。 */
export function latestStatus(records: readonly TraceRecord[]): 'archived' | 'deleted' | 'active' | undefined {
  let status: 'archived' | 'deleted' | 'active' | undefined;
  for (const record of records) {
    if (record.type === 'meta' && record.kind === 'status') {status = record.status;}
  }
  return status;
}

/** 最后一次角色切换：最后一条 kind='profile-change' 的 meta 的 profile；没有则返回 undefined。 */
export function latestProfileChange(records: readonly TraceRecord[]): string | undefined {
  let profile: string | undefined;
  for (const record of records) {
    if (record.type === 'meta' && record.kind === 'profile-change') {profile = record.profile;}
  }
  return profile;
}

/**
 * 把用户给的三种形态——文件路径、会话 ID、标题——统一解析成会话 ID。
 * 优先级固定，避免歧义：
 *   ① .jsonl 结尾 → 视为路径，去后缀；
 *   ② 存在同名 <outputDir>/<x>.jsonl → 视为会话 ID；
 *   ③ 否则按标题匹配，唯一命中才返回（多命中返回歧义标记，由调用方报告）。
 * 返回 null = 未找到；返回 { ambiguous: true } = 标题歧义。
 */
export type TraceTarget
  = { readonly kind: 'id'; readonly sessionId: string; readonly filePath: string }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly string[] }
  | null;

export async function resolveTraceTarget(target: string, outputDir = DEFAULT_TRACE_DIR): Promise<TraceTarget> {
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
      // 按锚点消息 id 直接定位保留段；找不到即报错，不重算、不静默兼容。
      // 先算切片再清空，避免清空后丢掉待保留段；摘要复用落盘 id，因锚点可能指向它。
      const idx = history.findIndex((m) => m.id === record.startMessageId);
      if (idx < 0) {throw new Error(`compact 锚点消息不在历史中：${record.startMessageId}`);}
      const recent = history.slice(idx);
      history.splice(0);
      history.push(createSummaryMessage(record.summary, record.summaryMessageId), ...recent);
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
export function resolveTracePath(sessionID: string, outputDir = DEFAULT_TRACE_DIR): string {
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
    case 'meta': {
      // kind 是必填判别字段：缺失或未知判 invalid，不回填、不兼容旧格式。
      const kind = record['kind'];
      if (kind === 'title') {
        return shape(typeof record['title'] === 'string' && typeof record['sessionId'] === 'string',
          record as unknown as TraceRecord);
      }
      if (kind === 'status') {
        return shape(typeof record['status'] === 'string' && typeof record['sessionId'] === 'string',
          record as unknown as TraceRecord);
      }
      if (kind === 'profile-change') {
        return shape(typeof record['profile'] === 'string' && typeof record['sessionId'] === 'string',
          record as unknown as TraceRecord);
      }
      return { kind: 'invalid' };
    }
    case 'run':
      return shape(Array.isArray(record['messages']) && typeof record['sessionId'] === 'string', record as unknown as TraceRecord);
    case 'context': {
      const parsed = contextRecordSchema.safeParse(record);
      return parsed.success ? { kind: 'ok', record: parsed.data } : { kind: 'invalid' };
    }
    case COMPACT_EVENT:
      return shape(typeof record['summary'] === 'string' && typeof record['startMessageId'] === 'string' && typeof record['summaryMessageId'] === 'string', record as unknown as TraceRecord);
    default:
      return { kind: 'invalid' };
  }
}
