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

/**
 * 返回保留区的起点行，能保证切点不在 toolCalls 与其 tool 结果之间，
 * 也不会把 tool 结果后的 tool-image 附件与其对应 tool 消息拆开。
 */
export function compactionStart(history: readonly Message[], keepRecent: number): number {
  const desired = Math.max(0, history.length - Math.max(0, keepRecent));
  // 从期望切点向前找最近的安全边界：一条 assistant 且其全部 tool 结果（含随后的图片附件）都在其后的位置。
  for (let start = desired; start > 0; start -= 1) {
    const first = history[start];
    if (first?.role === 'tool' || isToolImageMessage(first)) {continue;} // 起点不能是 tool 或其图片附件
    if (first?.role !== 'assistant' || (first.toolCalls?.length ?? 0) === 0) {return start;}
    const needed = new Set(first.toolCalls?.map((call) => call.id));
    for (let i = start + 1; i < history.length; i += 1) {
      const message = history[i];
      if (message?.role !== 'tool' || message.toolCallId === undefined) {break;}
      needed.delete(message.toolCallId);
      // tool 结果后紧跟的同调用图片附件属于同一组，切点不能落在它们之间。
      const attached = history[i + 1];
      if (attached !== undefined && isToolImageMessage(attached) && attached.metadata?.['toolCallId'] === message.toolCallId) {i += 1;}
    }
    if (needed.size === 0) {return start;} // 调用与其结果/图片附件都在保留区里
  }
  return 0; // 不切
}

/** 工具返回的图片附件宿主消息：role=user，靠 metadata.kind 识别。 */
function isToolImageMessage(message: Message | undefined): boolean {
  return message !== undefined && message.role === 'user' && message.metadata?.['kind'] === 'tool-image';
}


/**
 * 一次压缩产出的两个稳定身份：切点锚与摘要消息自身。
 * 两者都要进 compact 事件——锚点可能指向前一条摘要，摘要自身也会被后一次压缩当作锚点。
 */
export interface CompactionIds {
  readonly startMessageId: string;
  readonly summaryMessageId: string;
}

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
   * 返回切点锚与摘要消息自身的 id，供 trace 的 compact 事件落盘——重放据此复用摘要身份，
   * 不再靠 keepRecent 重算，也不为摘要重新生成 id。保留段为空不允许落盘。
   *
   * 切点必须落在工具轮边界：assistant(toolCalls) 与其 tool 结果是一个不可分的组，
   * tool 结果后的 tool-image 附件也随同调用一起保留；拆开会让窗口以孤儿 tool 消息
   * 或孤立的"请直接看图"开头。
   */
  compact(summary: string, keepRecent: number): CompactionIds {
    const system = this.history.filter(isOriginalSystem);
    const conversation = this.history.filter((message) => !isOriginalSystem(message));
    const start = compactionStart(conversation, keepRecent);
    const recent = conversation.slice(start);
    const anchor = recent[0];
    if (anchor === undefined) {throw new Error('Session.compact: 保留段为空，不允许压缩');}
    const summaryMessage = createSummaryMessage(summary);
    this.history = [...system, summaryMessage, ...recent];
    return { startMessageId: anchor.id, summaryMessageId: summaryMessage.id };
  }
}
