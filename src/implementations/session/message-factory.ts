/**
 * message-factory.ts —— 消息构造的唯一入口
 *
 * Message 的内容恒为片段数组。这个工厂把裸字符串包成单个文本片段，可选字段只在
 * 有值时进对象。所有构造都从这里走，下游就永远不必判断内容到底是字符串还是数组
 * ——把不变式做进构造函数，比在文档里提醒可靠。
 */
import { randomUUID } from 'node:crypto';
import type { Message, MessageContent, MessagePart, MessageRole, SummaryKind, ToolCall } from '../../types/index.js';

/** createMessage 接受的入参。 */
export interface CreateMessageInput {
  readonly role: MessageRole;                                   // 角色，必填
  readonly content: string | readonly MessagePart[];            // 字符串或片段数组
  readonly toolCalls?: readonly ToolCall[];                     // assistant 请求工具时
  readonly toolCallId?: string;                                 // tool 消息回链用
  readonly metadata?: Readonly<Record<string, unknown>>;        // 可选元数据
  readonly id?: string;                                         // 测试/回放可指定
  readonly createdAt?: number;                                  // 测试/回放可指定
}

export function createMessage(input: CreateMessageInput): Message {
  // 关键一步：字符串 → 单 TextPart；已是数组 → 浅拷贝一份（不与外部共享引用）。
  const content: MessageContent = typeof input.content === 'string'
    ? [{ type: 'text', text: input.content }]
    : [...input.content];

  return {
    id: input.id ?? randomUUID(),         // ?? 只兜 null/undefined，缺省生成 UUID
    role: input.role,
    content,
    createdAt: input.createdAt ?? Date.now(),
    // 条件展开：只有给了才放字段——保证产物里没有 undefined 字段。
    ...(input.toolCalls !== undefined ? { toolCalls: input.toolCalls } : {}),
    ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

/** 造一条 system 消息（角色指令）。 */
export function createSystemMessage(content: string): Message {
  return createMessage({ role: 'system', content });
}

/**
 * 压缩摘要的标记值：靠它把最初的系统指令与压缩后补进去的摘要区分开。
 * 取值由契约层的 `SummaryKind` 钉住（与历史侧的压缩事件判别值并置声明），
 * 本常量是窗口侧唯一写它的地方；改成别的字面量会当场编译失败。
 */
export const SUMMARY_KIND: SummaryKind = 'summary';

/** 是否是压缩补进去的摘要消息（面板与循环想识别摘要只问这一句，不重写字面量）。 */
export function isSummaryMessage(message: Message): boolean {
  return message.role === 'system' && message.metadata?.kind === SUMMARY_KIND;
}

/** 是否是原始 system 且不是压缩摘要。 */
export function isOriginalSystem(message: Message): boolean {
  return message.role === 'system' && !isSummaryMessage(message);
}

/** 造一条压缩摘要消息（system 角色，带 kind 标记）；传 id 时复用落盘身份，不重新生成。 */
export function createSummaryMessage(summary: string, id?: string): Message {
  return {
    id: id ?? randomUUID(),
    role: 'system',
    content: [{ type: 'text', text: summary }],
    createdAt: Date.now(),
    metadata: { kind: SUMMARY_KIND },
  };
}
