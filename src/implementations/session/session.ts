/**
 * session.ts —— 对话历史窗口（发给模型的上下文）
 *
 * 作用：存下这次会话给模型看的消息，对话过程内只允许追加、只允许读快照。
 * 注意：真实聊天记录的唯一权威是 Trace（磁盘）；Session 是可被压缩的窗口，
 * 压缩属对话过程之外，直接经 compact 改写，不经过 append。
 */
import { randomUUID } from 'node:crypto';
import type { Message } from '../../types/index.js';
import { createSummaryMessage, isOriginalSystem } from './message-factory.js';


/** Session 构造选项。 */
export interface SessionOptions {
  readonly id?: string;                          // 稳定标识，默认新 UUID
  readonly initialHistory?: readonly Message[];  // 初始历史（恢复/回放用）
}

export class Session {
  /** 会话的稳定标识：用于工具上下文、trace 文件命名。 */
  readonly id: string;

  /** 窗口本体；private，外界只能经 append / getHistory / compact 访问。 */
  private history: Message[] = [];

  constructor(options: SessionOptions = {}) {
    this.id = options.id ?? randomUUID();
    for (const message of options.initialHistory ?? []) {
      this.append(message);
    }
  }

  /**
   * 对话过程内的唯一写入口。
   * 安全护栏：tool 消息必须带 toolCallId，否则无法追溯「结果对应哪次调用」。
   */
  append(message: Message): void {
    if (message.role === 'tool' && message.toolCallId === undefined) {
      throw new Error('Session.append: tool 消息必须携带 toolCallId');
    }
    this.history.push(message);
  }

  /** 只读快照：返回数组的浅拷贝，调用方改不动内部顺序/成员。 */
  getHistory(): readonly Message[] {
    return [...this.history];
  }

  /** 当前消息条数。 */
  get size(): number {
    return this.history.length;
  }

  /**
   * 上下文压缩（过程之外）：保留原始 system 指令与最近 keepRecent 条对话，
   * 更早的对话替换为一条摘要。摘要带 SUMMARY_KIND 标记，与原始 system 区分。
   */
  compact(summary: string, keepRecent: number): void {
    const system = this.history.filter(isOriginalSystem);
    const conversation = this.history.filter((message) => !isOriginalSystem(message));
    const recent = conversation.slice(-keepRecent);
    this.history = [...system, createSummaryMessage(summary), ...recent];
  }
}
