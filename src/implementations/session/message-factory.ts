/**
 * message-factory.ts —— 消息规范化的"唯一入口"
 *
 * 作用：构造一条规范化、不可变的 Message。
 *
 * 为什么所有消息都要经它：Message.content 恒为 readonly MessagePart[]。
 * 这个函数是唯一"把关点"，把裸字符串统一转成片段数组，于是下游永远是数组，
 * 永远不用写 `typeof content === 'string'` 这种判断。
 */
import { randomUUID } from 'node:crypto';
import type { Message, MessageContent, MessagePart, MessageRole, ToolCall } from '../../types/index.js';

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

/** 压缩摘要的标记值：用它区分「原始 system 指令」与「压缩摘要」。 */
export const SUMMARY_KIND = 'summary' as const;

/** 是否原始 system（角色指令；不是压缩摘要）。 */
export function isOriginalSystem(message: Message): boolean {
  return message.role === 'system' && message.metadata?.kind !== SUMMARY_KIND;
}

/** 造一条压缩摘要消息（system 角色，带 kind 标记）。 */
export function createSummaryMessage(summary: string): Message {
  return {
    id: randomUUID(),
    role: 'system',
    content: [{ type: 'text', text: summary }],
    createdAt: Date.now(),
    metadata: { kind: SUMMARY_KIND },
  };
}