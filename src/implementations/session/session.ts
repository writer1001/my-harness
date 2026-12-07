/**
 * session.ts —— 对话窗口
 *
 * 存放发给模型看的那份对话。循环之内只许追加、只许取快照；唯一的例外是压缩——
 * 过程外的 compact 入口直接改写窗口，不经过追加。两者分工由此清楚：追加是过程内
 * 的事实，压缩是对过程的改写。
 *
 * 窗口不是历史真相。磁盘上只追加的记录才是；窗口可以被压缩，也随时可以从记录
 * 重放重建。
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
   * 安全护栏：tool 消息必须带 toolCallId，否则结果对应哪次调用就无从追溯。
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
