import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { Message } from '../types/index.js';
import type { TodoItem } from '../implementations/tools/agent/todo-write-tool.js';
import type { TraceCompactRecord, TraceMetaRecord, TraceRecord, TraceRunRecord } from './recorder.js';
import { diag } from '../utils/logger.js';
import { createSummaryMessage } from '../implementations/session/index.js';

export interface TraceListEntry {
  readonly sessionId: string;
  readonly title: string;
  readonly filePath: string;
  readonly userMessages: number;
  readonly modifiedAt: string;
  /** 子代理会话的父 id（非子会话为 undefined）：列表据此标记，并提醒删除不影响父会话。 */
  readonly parentSession?: string;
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

/** 读 trace 文件；每行经 Zod 收窄成 meta/run/compact（坏行跳过，形状不符即弃）。 */
export async function readTraceFile(path: string): Promise<readonly TraceRecord[]> {
  const raw = await readFile(path, 'utf8');
  const records: TraceRecord[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') {continue;}
    const parsed = parseTraceLine(line);
    if (parsed !== undefined) {records.push(parsed);}
  }
  return records;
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
      const records = await readTraceFile(filePath);
      if (records.length === 0) {continue;}
      const userMessages = records.reduce(
        (count, r) => (r.type === 'run' ? count + r.messages.filter((m) => m.role === 'user').length : count),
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

/** 重放整份日志得到窗口历史：run 追加、compact 用摘要替换旧消息、meta 不参与消息。 */
export function replayHistory(records: readonly TraceRecord[]): Message[] {
  const history: Message[] = [];
  for (const record of records) {
    if (record.type === 'run') {
      history.push(...record.messages);
    } else if (record.type === 'compact') {
      const recent = history.slice(-record.keepRecent);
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
 * 单行 → TraceRecord：以 type 判别字段收窄。缺 type 或类型未知即视为不可用（返回 undefined 跳过），
 * 字段不全的记录同样丢弃——宁缺勿错，坏行不该污染整份历史（旧版本回填逻辑已移除，不向后兼容）。
 */
function parseTraceLine(line: string): TraceRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined; // 写了一半的坏行
  }
  if (typeof raw !== 'object' || raw === null || !('type' in raw)) {return undefined;}
  const record = raw as Record<string, unknown>;
  switch (record['type']) {
    case 'meta':
      return typeof record['title'] === 'string' && typeof record['sessionId'] === 'string'
        ? record as unknown as TraceMetaRecord
        : undefined;
    case 'run':
      return Array.isArray(record['messages']) && typeof record['sessionId'] === 'string'
        ? record as unknown as TraceRunRecord
        : undefined;
    case 'compact':
      return typeof record['summary'] === 'string' && typeof record['keepRecent'] === 'number'
        ? record as unknown as TraceCompactRecord
        : undefined;
    default:
      return undefined;
  }
}
