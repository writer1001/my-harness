import { appendFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { CompactionEvent, Message, TokenUsage } from '../types/index.js';
import type { TodoItem } from '../implementations/tools/agent/todo-write-tool.js';
import { listTraces, readTraceFile, latestParent } from './reader.js';
import { diag } from '../utils/logger.js';

/** 标题的来源：default=session_N 占位；auto=AI 首轮生成；manual=用户填写；sub=子代理会话。 */
export type TraceTitleOrigin = 'default' | 'auto' | 'manual' | 'sub';

/**
 * meta 事件：会话身份与状态的追加声明。
 * 文件只追加，改名/改状态=追加新 meta；读取方取**最后一条**生效。
 * 不进模型窗口（它是审计材料，不是对话内容）。
 *
 * kind 判别联合：title（标题声明）、status（归档/废弃状态）、profile-change（角色切换历史）。
 * 每种 kind 有自己的字段；读侧按 kind 取最后一条。
 */
export type TraceMetaRecord =
  | {
      readonly type: 'meta';
      readonly kind: 'title';
      readonly sessionId: string;
      readonly title: string;
      readonly at: string;
      readonly origin: TraceTitleOrigin;
      /** 仅 origin='sub'：派出本会话的父会话 id。 */
      readonly parent?: string;
    }
  | {
      readonly type: 'meta';
      readonly kind: 'status';
      readonly sessionId: string;
      /** archived=已完结，deleted=已废弃，active=恢复活动。 */
      readonly status: 'archived' | 'deleted' | 'active';
      readonly at: string;
    }
  | {
      readonly type: 'meta';
      readonly kind: 'profile-change';
      readonly sessionId: string;
      /** 本轮切换到的角色名。 */
      readonly profile: string;
      readonly at: string;
    };

/**
 * prompt 审计：本轮"装配提示"的指纹。
 *
 * run 事件除了记对话增量，还包含系统提示、记忆索引与工具表的指纹，这三项也是每轮固定成本的大头。
 * 存哈希与长度足以回答"这一轮读到的提示是不是同一份"。
 *
 * 覆盖边界：记的是**装配提示**，不是模型读到的全文。
 * 收束指令（SALVAGE_DIRECTIVE、finalizing 提示）在发送瞬间拼进消息数组、不进 session，
 * 故收束轮次不计入——那两段是挽具的临时指令，不是装配产物。
 */
export interface TracePromptAudit {
  /** 系统提示全文的字符数。*/
  readonly systemChars: number;
  /** systemChars 的 sha256 前 8 位。*/
  readonly systemHash: string;
  /** 工具表的条数、字符数与 sha256 前 8 位。 */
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
  /** 末次发送被真折叠的 toolCallId 水位（投影本身是确定性重算，不靠该字段恢复）。 */
  readonly folded?: readonly string[];
  /** 本轮装配提示的指纹（可选：重放不依赖它）。 */
  readonly promptAudit?: TracePromptAudit;
  readonly messages: readonly Message[];
}

/**
 * compact 事件的判别值：写侧只声明一次，读侧共用。
 * 历史里的"一次压缩"与窗口里的"一条摘要消息"是同一件事。
 */
export const COMPACT_EVENT: CompactionEvent = 'compact';

/** compact 事件：一次压缩（摘要 + 切点锚 + 摘要自身的 id）；usage 让摘要调用的 token 可单独归属。 */
export interface TraceCompactRecord {
  readonly type: CompactionEvent;
  readonly summary: string;
  /** 保留段第一条消息的 id；重放时据此直接定位切点，找不到即报错。 */
  readonly startMessageId: string;
  /** 摘要消息自身的 id；重放时复用，因锚点可能指向它。 */
  readonly summaryMessageId: string;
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

/** trace 的一条记录：meta / run / compact / context。 */
export type TraceRecord = TraceMetaRecord | TraceRunRecord | TraceCompactRecord | TraceContextRecord;

/** 默认序列名（未命名会话的占位形态），序号分配据此匹配。 */
export const DEFAULT_TITLE_RE = /^session_(\d+)$/;

export interface TraceRecorderOptions {
  /** trace 目录（由 config traceDir 注入）。 */
  readonly outputDir: string;
}

export class TraceRecorder {
  private readonly outputDir: string;

  constructor(options: TraceRecorderOptions) {
    this.outputDir = resolve(options.outputDir);
  }
  /** 用 sessionId 打开指定 Trace。*/
  fileFor(sessionId: string): string {
    return resolve(this.outputDir, `${sessionId}.jsonl`);
  }

  /** 注入必须先落盘再进窗口，写失败交调用方处理。 */
  async recordContext(record: TraceContextRecord): Promise<void> {
    await this.writeRecord(record.sessionId, record);
  }

  /** 追加一条 run 事件。 */
  async recordRun(record: TraceRunRecord): Promise<void> {
    await this.append(record.sessionId, record);
  }

  /** 追加一条 compact 事件（startMessageId = 切点锚，summaryMessageId = 摘要自身的 id）。 */
  async recordCompaction(sessionId: string, summary: string, startMessageId: string, summaryMessageId: string, usage?: TokenUsage): Promise<void> {
    await this.append(sessionId, { type: COMPACT_EVENT, summary, startMessageId, summaryMessageId, ...(usage !== undefined ? { usage } : {}) });
  }

  /** 追加一条 title meta（标题声明）。 */
  async appendTitle(sessionId: string, title: string, origin: TraceTitleOrigin, parent?: string): Promise<void> {
    await this.append(sessionId, {
      type: 'meta', kind: 'title', sessionId, title, at: new Date().toISOString(), origin,
      ...(parent !== undefined ? { parent } : {}),
    });
  }

  /** 追加一条 status meta（归档/废弃状态）。 */
  async appendStatus(sessionId: string, status: 'archived' | 'deleted' | 'active'): Promise<void> {
    await this.append(sessionId, {
      type: 'meta', kind: 'status', sessionId, status, at: new Date().toISOString(),
    });
  }

  /** 追加一条 profile-change meta（角色切换历史）。 */
  async appendProfileChange(sessionId: string, profile: string): Promise<void> {
    await this.append(sessionId, {
      type: 'meta', kind: 'profile-change', sessionId, profile, at: new Date().toISOString(),
    });
  }

  /**
   * 分配下一个默认序列名 session_N：N = 各文件里已出现默认名的最大序号 +1。
   * 定名必须**落盘**而非读取时现算——否则删掉 session_1 后所有会话显示名集体前移，
   * 按名定位会指错。两进程同时开新会话才可能撞名（自用场景接受，不做锁）。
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

  /**
   * 删除一个会话：trace 文件 + todo 侧车一起走；产物（output/）刻意不碰——账本归账本。
   * 子会话（origin='sub'）随父会话递归删除：子 trace 的唯一价值是审计父任务的中间过程，
   * 父都没了就是纯垃圾，不应留下独立清理策略。
   */
  async removeTrace(sessionId: string): Promise<void> {
    await rm(this.fileFor(sessionId), { force: true });
    await rm(this.todoPath(sessionId), { force: true });
    // 递归找子会话（parent==sessionId），全部连带删除。
    const children = await listTraces(this.outputDir, { includeSub: true });
    for (const child of children) {
      const childParent = await this.findParent(child.sessionId);
      if (childParent === sessionId) {
        await this.removeTrace(child.sessionId);
      }
    }
  }

  /** 找会话的父 id（从 trace 文件的 meta 事件读）。 */
  private async findParent(sessionId: string): Promise<string | undefined> {
    try {
      const records = await readTraceFile(this.fileFor(sessionId));
      return latestParent(records);
    } catch {
      return undefined;
    }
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
