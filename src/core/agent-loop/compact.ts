/**
 * compact.ts —— 窗口过长时的压缩
 *
 * 历史超过阈值时，把更早的消息交给模型总结成一段摘要，改写窗口，保留最近几条原文。
 * 这是过程外的操作：不经过循环的追加入口，直接改写窗口，所以它有独立的事件类型进
 * 历史，重放时按该事件重建。是否启用、阈值、保留条数、摘要提示词全部由角色文件声明，
 * 本文件只留一条兜底的中文提示词。
 *
 * 摘要调用的用量交回调用方并入本轮账目；失败不阻断对话——压缩是锦上添花，
 * 把原因带回交给呈现层即可。
 */

import { randomUUID } from 'node:crypto';
import type { ContextConfig, LLMProvider, Message, TokenUsage } from '../../types/index.js';
import { type Session, isOriginalSystem } from '../../implementations/session/index.js';
import { extractText } from './messages.js';

const DEFAULT_SUMMARIZE_PROMPT = '把以下对话压缩成简要摘要，保留关键事实、用户目标与未完成事项，用中文。';

export interface CompactResult {
  readonly changed: boolean;
  readonly summary?: string;      // 发生压缩时的摘要文本
  readonly keepRecent?: number;   // 发生压缩时的保留条数（仅呈现用，重放不依赖）
  readonly startMessageId?: string; // 保留段第一条消息的 id（重放锚点）
  readonly summaryMessageId?: string; // 摘要消息自身的 id（重放时复用）
  readonly usage?: TokenUsage;    // 摘要调用用量
  readonly error?: string;        // 压缩失败原因（仅诊断展示用，不阻断主流程）
}

export async function compactSession(
  session: Session,
  llm: LLMProvider,
  config: ContextConfig,
): Promise<CompactResult> {
  if (!config.enabled) {return { changed: false };}
  const history = session.getHistory();
  // 条数阈值或字符阈值任一超限即压缩。字符阈值覆盖 fold 折叠不到的正文膨胀：
  // 超长 assistant 回答、大量 user 消息——它们的体积不会因 tool_result 折叠而下降。
  const byMessages = session.size > config.maxMessages;
  const byChars = config.maxChars !== undefined && historyChars(history) > config.maxChars;
  if (!byMessages && !byChars) {return { changed: false };}

  const conversation = history.filter((message) => !isOriginalSystem(message));
  const older = conversation.slice(0, conversation.length - config.keepRecent);

  try {
    const { summary, usage } = await summarize(llm, older, config.summarizePrompt);
    const ids = session.compact(summary, config.keepRecent);
    return { changed: true, summary, keepRecent: config.keepRecent, ...ids, ...(usage !== undefined ? { usage } : {}) };
  } catch (error: unknown) {
    // 压缩是锦上添花：失败只跳过并上报原因，由调用方播报，不阻断对话。
    return { changed: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function summarize(
  llm: LLMProvider,
  messages: readonly Message[],
  customPrompt?: string,
): Promise<{ summary: string; usage?: TokenUsage }> {
  const prompt = customPrompt ?? DEFAULT_SUMMARIZE_PROMPT;
  const request: Message[] = [
    { id: randomUUID(), role: 'system', content: [{ type: 'text', text: prompt }], createdAt: Date.now() },
    { id: randomUUID(), role: 'user', content: [{ type: 'text', text: messages.map(renderForSummary).join('\n') }], createdAt: Date.now() },
  ];
  const response = await llm.chat(request);
  return {
    summary: extractText(response.message),
    ...(response.usage !== undefined ? { usage: response.usage } : {}),
  };
}

/** 历史正文的字符总量：只计文本与工具结果正文，不计调用参数与元信息——它们体积小且稳定。 */
function historyChars(history: readonly Message[]): number {
  let total = 0;
  for (const message of history) {
    for (const part of message.content) {
      if (part.type === 'text') {total += part.text.length;}
      else if (part.type === 'tool_result') {total += part.content.length;}
    }
  }
  return total;
}

function renderForSummary(message: Message): string {
  const text = message.content
    .map((part) => {
      if (part.type === 'text') {return part.text;}
      if (part.type === 'tool_result') {return `[工具结果] ${part.content}`;}
      return '';
    })
    .filter((segment) => segment !== '')
    .join(' ');
  return `${message.role}: ${text}`;
}
