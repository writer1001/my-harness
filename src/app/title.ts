/**
 * title.ts —— 会话自动命名（harness 驱动，非模型工具）
 *
 * 市面做法（ChatGPT/Claude 同款）：首轮结束后由框架单独发一次小调用总结标题，
 * 而不是让主模型调工具——工具路线看模型心情（忘调就没名）、污染工具契约、
 * 多占一轮对话；harness 路线每会话必得名，代价仅一次 ~100 token 调用。
 * 失败策略同 manifest 取向：静默保留默认名 session_N，绝不打断对话。
 */
import { createMessage } from '../implementations/session/index.js';
import type { LLMProvider, Message } from '../types/index.js';
import { truncateToWidth } from '../utils/display.js';

/** 喂给命名调用的原料上限：标题靠首问就能定，答文只取头部防 token 浪费。 */
const INPUT_CAP = 200;
const REPLY_CAP = 400;
/** 命名调用的硬时限：超过即放弃（用户在等下一轮，不等标题）。 */
const TITLE_TIMEOUT_MS = 15_000;
/** AI 产出的标题显示宽上限（手动 rename 同限）。 */
export const TITLE_MAX_WIDTH = 40;

const TITLE_SYSTEM =
  '你是会话标题生成器。根据用户首问与回答，给出 4~12 个字的标题：名词性短语，'
  + '不加引号、不加标点、不写完整句子，只输出标题本身。';

/**
 * 清洗标题候选：折叠空白为单空格、去首尾引号/标点、滤控制字符，全空返回 undefined。
 * rename 与 AI 产出共用；长度策略各调用方自定（rename 超限拒绝、auto 截断）。
 */
export function cleanTitle(raw: string): string | undefined {
  const stripped = raw.replace(/[\u0000-\u001f\u007f]/g, ' ');
  const collapsed = stripped.replace(/\s+/g, ' ').trim();
  const quoted = collapsed.replace(/^["'“”‘’「」『』【」]+|["'“”‘’「」『』】]+$/g, '').trim();
  return quoted === '' ? undefined : quoted;
}

/** 生成会话标题；任何失败（网络/超时/产出不可用）返回 undefined 由调用方保默认名。 */
export async function suggestTitle(llm: LLMProvider, input: string, reply: string): Promise<string | undefined> {
  try {
    const history: Message[] = [
      createMessage({ role: 'system', content: TITLE_SYSTEM }),
      createMessage({
        role: 'user',
        content: `问题：${input.slice(0, INPUT_CAP)}\n回答：${reply.slice(0, REPLY_CAP)}`,
      }),
    ];
    const response = await llm.chat(history, {
      maxTokens: 32,
      temperature: 0.3,
      signal: AbortSignal.timeout(TITLE_TIMEOUT_MS),
    });
    const text = response.message.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('');
    const title = cleanTitle(text);
    return title !== undefined ? truncateToWidth(title, TITLE_MAX_WIDTH) : undefined;
  } catch {
    return undefined;
  }
}
