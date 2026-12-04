import { randomUUID } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Message, TokenUsage } from '../types/index.js';
import type { TodoItem } from '../implementations/tools/agent/todo-write-tool.js';
import type {TraceRecord, TraceRunRecord} from './recorder.js';
import { diag } from '../utils/logger.js';
import { createSummaryMessage } from '../implementations/session/index.js';

export interface TraceListEntry {
  readonly sessionId: string;
  readonly title: string;
  readonly filePath: string;
  readonly userMessages: number;
  readonly modifiedAt: string;
}

/** 读 trace 文件；旧记录（无 type）按 run 事件兼容补缺。 */
export async function readTraceFile(path: string): Promise<readonly TraceRecord[]> {
  const raw = await readFile(path, 'utf8');
  return raw.split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => normalizeRecord(JSON.parse(line)));
}

export async function listTraces(outputDir = 'traces'): Promise<readonly TraceListEntry[]> {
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
      const firstRun = records.find((r) => r.type === 'run');
      const userMessages = records.reduce(
        (count, r) => (r.type === 'run' ? count + r.messages.filter((m) => m.role === 'user').length : count),
        0,
      );
      const info = await stat(filePath);
      entries.push({
        sessionId: name.slice(0, -('.jsonl'.length)),
        title: summarizeTitle(firstRun?.type === 'run' ? firstRun.input : ''),
        filePath,
        userMessages,
        modifiedAt: info.mtime.toISOString(),
      });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      diag('trace', `读取 ${name} 失败：${reason}`);
    }
  }
  return entries;
}

/** 重放整份日志得到窗口历史：run 追加、compact 用摘要替换旧消息。 */
export function replayHistory(records: readonly TraceRecord[]): Message[] {
  const history: Message[] = [];
  for (const record of records) {
    if (record.type === 'run') {
      history.push(...record.messages);
    } else {
      const recent = history.slice(-record.keepRecent);
      history.splice(0);
      history.push(createSummaryMessage(record.summary), ...recent);
    }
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

/** 提取全部 assistant 消息（跳 compact，供 replay 测试）。 */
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

/** 把「会话 ID 或文件路径」组装成 trace 文件路径。 */
export function resolveTracePath(sessionID: string, outputDir = 'traces'): string {
  if (sessionID.endsWith('.jsonl')) {
    return resolve(sessionID);
  }
  return resolve(outputDir, `${sessionID}.jsonl`);
}

/** 读 todo 清单（continue 恢复用）；不存在返回 undefined。 */
export async function readTodos(outputDir: string, sessionId: string): Promise<readonly TodoItem[] | undefined> {
  try {
    const raw = await readFile(resolve(outputDir, 'session', `${sessionId}.todo.json`), 'utf8');
    return JSON.parse(raw) as TodoItem[];
  } catch {
    return undefined;
  }
}

/** 旧记录（无 type 字段）→ run 事件，补缺字段。 */
function normalizeRecord(raw: unknown): TraceRecord {
  if (typeof raw === 'object' && raw !== null && 'type' in raw) {
    return raw as TraceRecord;
  }
  const run = (raw ?? {}) as Partial<TraceRunRecord> & { messages?: Message[]; usage?: TokenUsage };
  return {
    type: 'run',
    sessionId: run.sessionId ?? '',
    profileName: run.profileName ?? '',
    startedAt: run.startedAt ?? '',
    endedAt: run.endedAt ?? '',
    input: run.input ?? '',
    turns: run.turns ?? 0,
    finishReason: run.finishReason ?? 'stop',
    toolCallsCount: run.toolCallsCount ?? 0,
    ...(run.usage !== undefined ? { usage: run.usage } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
    messages: run.messages ?? [],
  };
}

function summarizeTitle(text: string): string {
  const joined = text.replace(/\s+/g, ' ').trim();
  return joined.length > 30 ? `${joined.slice(0, 30)}…` : joined;
}
