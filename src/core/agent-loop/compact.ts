import { randomUUID } from 'node:crypto';
import type { ContextConfig, LLMProvider, Message, TokenUsage } from '../../types/index.js';
import { type Session,isOriginalSystem  } from '../../implementations/session/index.js';
import { extractText } from './messages.js';

const DEFAULT_SUMMARIZE_PROMPT = '把以下对话压缩成简要摘要，保留关键事实、用户目标与未完成事项，用中文。';

export interface CompactResult {
  readonly changed: boolean;
  readonly summary?: string;      // 发生压缩时的摘要文本
  readonly keepRecent?: number;   // 发生压缩时的保留条数
  readonly usage?: TokenUsage;    // 摘要调用用量
  readonly error?: string;        // 压缩失败原因（仅诊断展示用，不阻断主流程）
}

export async function compactSession(
  session: Session,
  llm: LLMProvider,
  config: ContextConfig,
): Promise<CompactResult> {
  if (!config.enabled || session.size <= config.maxMessages) {
    return { changed: false };
  }
  const history = session.getHistory();
  const conversation = history.filter((message) => !isOriginalSystem(message));
  const older = conversation.slice(0, conversation.length - config.keepRecent);

  try {
    const { summary, usage } = await summarize(llm, older, config.summarizePrompt);
    session.compact(summary, config.keepRecent);
    return { changed: true, summary, keepRecent: config.keepRecent, ...(usage !== undefined ? { usage } : {}) };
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
