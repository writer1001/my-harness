import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Message, TokenUsage } from '../types/index.js';
import type { TodoItem } from '../implementations/tools/agent/todo-write-tool.js';
import { diag } from '../utils/logger.js';

/** run 事件：一轮 run 的消息增量。 */
export interface TraceRunRecord {
  readonly type: 'run';
  readonly sessionId: string;
  readonly profileName: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly input: string;
  readonly turns: number;
  readonly finishReason: string;
  readonly toolCallsCount: number;
  readonly usage?: TokenUsage;
  readonly error?: string;
  readonly messages: readonly Message[];
}

/** compact 事件：一次压缩（把窗口旧消息替换成摘要）；usage 让摘要调用的 token 可单独归属。 */
export interface TraceCompactRecord {
  readonly type: 'compact';
  readonly summary: string;
  readonly keepRecent: number;
  readonly usage?: TokenUsage;
}

/** trace 的一条记录：run 或 compact（同一份聊天记录，混合追加）。 */
export type TraceRecord = TraceRunRecord | TraceCompactRecord;

export interface TraceRecorderOptions {
  readonly outputDir?: string;
}

export class TraceRecorder {
  private readonly outputDir: string;

  constructor(options: TraceRecorderOptions = {}) {
    this.outputDir = resolve(options.outputDir ?? 'traces');
  }

  fileFor(sessionId: string): string {
    return resolve(this.outputDir, `${sessionId}.jsonl`);
  }

  /** 追加一条 run 事件。 */
  async recordRun(record: TraceRunRecord): Promise<void> {
    await this.append(record.sessionId, record);
  }

  /** 追加一条 compact 事件。 */
  async recordCompaction(sessionId: string, summary: string, keepRecent: number, usage?: TokenUsage): Promise<void> {
    await this.append(sessionId, { type: 'compact', summary, keepRecent, ...(usage !== undefined ? { usage } : {}) });
  }

  /** 覆盖写 todo 当前清单（几十字节，覆盖无妨）。 */
  async writeTodos(sessionId: string, todos: readonly TodoItem[]): Promise<void> {
    try {
      await mkdir(resolve(this.outputDir, 'session'), { recursive: true });
      await writeFile(this.todoPath(sessionId), `${JSON.stringify(todos)}\n`, 'utf8');
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      diag('trace', `写入 todo 失败：${reason}`);
    }
  }

  private async append(sessionId: string, record: TraceRecord): Promise<void> {
    try {
      await mkdir(this.outputDir, { recursive: true });
      const line = `${JSON.stringify(record)}\n`;
      await appendFile(this.fileFor(sessionId), line, 'utf8');
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      diag('trace', `写入失败：${reason}`);
    }
  }

  private todoPath(sessionId: string): string {
    return resolve(this.outputDir, 'session', `${sessionId}.todo.json`);
  }
}
