import { appendFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { CompactionEvent, Message, TokenUsage } from '../types/index.js';
import type { TodoItem } from '../implementations/tools/agent/todo-write-tool.js';
import { diag } from '../utils/logger.js';

/**
 * prompt 审计：本轮"装配提示"的指纹。
 *
 * 它补上 trace 的一个盲区：run 事件只记对话增量，不含系统提示、记忆索引与工具表——
 * 而这三项才是每轮固定成本的大头。存哈希与长度而非全文：全文会让每条 run 膨胀几 KB，
 * 哈希足以回答"这一轮模型读到的提示是不是同一份"。
 *
 * 覆盖边界（说清省略，才是诚实的审计）：它记的是**装配提示**，不是模型读到的全文。
 * 收束指令（SALVAGE_DIRECTIVE、finalizing 提示）在发送瞬间拼进消息数组、从不进 session，
 * 故收束轮次不计入——那两段是挽具的临时指令，不是装配产物。
 */
export interface TracePromptAudit {
  /** 系统提示全文（含拼在末尾的记忆索引）的字符数与 sha256 前 8 位。 */
  readonly systemChars: number;
  readonly systemHash: string;
  /** 工具表（name/description/parameters 序列化）的条数、字符数与哈希。 */
  readonly toolsCount: number;
  readonly toolsChars: number;
  readonly toolsHash: string;
}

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
  /** 末次发送被真折叠的 toolCallId 水位（预览裁剪不计入；投影本身是确定性重算，不靠它恢复）。 */
  readonly folded?: readonly string[];
  /** 本轮装配提示的指纹（可选：旧 trace 没有；重放不依赖它）。 */
  readonly promptAudit?: TracePromptAudit;
  readonly messages: readonly Message[];
}

/**
 * compact 事件的判别值：写侧只在这里声明一次，读侧（重放、体检、面板时间线）共用。
 * 历史里的"一次压缩"与窗口里的"一条摘要消息"是同件事的两面，取值并置在契约层，
 * 因此这里不是随手写个字符串：改它就得同时改会话层，编译当场拦住。
 */
export const COMPACT_EVENT: CompactionEvent = 'compact';

/** compact 事件：一次压缩（把窗口旧消息替换成摘要）；usage 让摘要调用的 token 可单独归属。 */
export interface TraceCompactRecord {
  readonly type: CompactionEvent;
  readonly summary: string;
  readonly keepRecent: number;
  readonly usage?: TokenUsage;
}

/** 一条人工上下文：独立落盘，重放时作为 user 消息，不计为一轮。 */
export interface TraceContextRecord {
  readonly type: 'context';
  readonly sessionId: string;
  readonly at: string;
  readonly source: 'cli-inject' | 'repl-inject';
  readonly message: Message;
}

/** 标题的来源：default=session_N 占位；auto=AI 首轮生成；manual=用户 rename；sub=子代理会话。 */
export type TraceTitleOrigin = 'default' | 'auto' | 'manual' | 'sub';

/** meta 事件：会话标题的一条声明。文件只追加，改名=追加新 meta；读取方取**最后一条**生效。 */
export interface TraceMetaRecord {
  readonly type: 'meta';
  readonly sessionId: string;
  readonly title: string;
  readonly at: string;
  readonly origin: TraceTitleOrigin;
  /** 仅 origin='sub'：派出本会话的父会话 id（审计与列表标记用；父删不连带删子）。 */
  readonly parent?: string;
}

/** trace 的一条记录：meta / run / compact / context（同一份聊天日志，混合追加）。 */
export type TraceRecord = TraceMetaRecord | TraceRunRecord | TraceCompactRecord | TraceContextRecord;

/** 默认序列名（未命名会话的占位形态），序号分配据此匹配。 */
export const DEFAULT_TITLE_RE = /^session_(\d+)$/;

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

  /** 注入必须先落盘再进窗口，写失败要交调用方处理，不走尽力记账。 */
  async recordContext(record: TraceContextRecord): Promise<void> {
    await this.writeRecord(record.sessionId, record);
  }

  /** 追加一条 run 事件。 */
  async recordRun(record: TraceRunRecord): Promise<void> {
    await this.append(record.sessionId, record);
  }

  /** 追加一条 compact 事件。 */
  async recordCompaction(sessionId: string, summary: string, keepRecent: number, usage?: TokenUsage): Promise<void> {
    await this.append(sessionId, { type: COMPACT_EVENT, summary, keepRecent, ...(usage !== undefined ? { usage } : {}) });
  }

  /** 追加一条 meta（标题声明）；default 名在新会话首轮开写时落定，sub 名额外带父 id。 */
  async appendMeta(sessionId: string, title: string, origin: TraceTitleOrigin, parent?: string): Promise<void> {
    await this.append(sessionId, {
      type: 'meta', sessionId, title, at: new Date().toISOString(), origin,
      ...(parent !== undefined ? { parent } : {}),
    });
  }

  /**
   * 分配下一个默认序列名 session_N：N = 各文件里已出现默认名的最大序号 +1。
   * 定名必须**落盘**而非读取时现算——否则删掉 session_1 后所有会话显示名集体前移，
   * 按名定位会指错。两进程同刻开新会话才可能撞名（自用场景接受，不做锁）。
   */
  async nextDefaultTitle(): Promise<string> {
    let max = 0;
    let names: string[];
    try {
      names = (await readdir(this.outputDir)).filter((name) => name.endsWith('.jsonl'));
    } catch {return 'session_1';} // 目录不存在 = 全新环境
    for (const name of names) {
      let raw: string;
      try {raw = await readFile(resolve(this.outputDir, name), 'utf8');}
      catch {continue;} // 读不到的文件不占序号
      // 直接对序列化形态做全局匹配（JSON.stringify 的键序与引号固定），免逐行 parse。
      for (const hit of raw.matchAll(/"title":"(session_\d+)"/g)) {
        const n = Number(DEFAULT_TITLE_RE.exec(hit[1] ?? '')?.[1]);
        if (Number.isFinite(n) && n > max) {max = n;}
      }
    }
    return `session_${max + 1}`;
  }

  /** 删除一个会话：trace 文件 + todo 侧车一起走；产物（output/）刻意不碰——账本归账本。 */
  async removeTrace(sessionId: string): Promise<void> {
    await rm(this.fileFor(sessionId), { force: true });
    await rm(this.todoPath(sessionId), { force: true });
  }

  /**
   * 覆盖写 todo 当前清单。不变式：**文件存在 ⇔ 清单非空**——空清单不落盘
   * （没有任务就没有侧车文件，避免 traces/todo/ 塞满 `[]`），曾有后清空则删文件。
   */
  async writeTodos(sessionId: string, todos: readonly TodoItem[]): Promise<void> {
    try {
      const path = this.todoPath(sessionId);
      if (todos.length === 0) {
        await rm(path, { force: true });
        return;
      }
      await mkdir(resolve(this.outputDir, 'todo'), { recursive: true });
      await writeFile(path, `${JSON.stringify(todos)}\n`, 'utf8');
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      diag('trace', `写入 todo 失败：${reason}`);
    }
  }

  private async append(sessionId: string, record: TraceRecord): Promise<void> {
    try {
      await this.writeRecord(sessionId, record);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      diag('trace', `写入失败：${reason}`);
    }
  }

  private async writeRecord(sessionId: string, record: TraceRecord): Promise<void> {
    await mkdir(this.outputDir, { recursive: true });
    await appendFile(this.fileFor(sessionId), `${JSON.stringify(record)}\n`, 'utf8');
  }

  private todoPath(sessionId: string): string {
    return resolve(this.outputDir, 'todo', `${sessionId}.todo.json`);
  }
}
