/**
 * router.ts —— LLM 后端故障转移（failover）
 *
 * 实现 LLMProvider，持有多个后端实例，按数组顺序尝试：当前后端抛错且（流式）尚未
 * 产出增量时，自动切下一个；全部失败则抛最后一个错误。
 */
import type { ChatOptions, ChatResponse, LLMProvider, Message, StreamChunk } from '../../types/index.js';
import { diag } from '../../utils/logger.js';

export class LLMProviderRouter implements LLMProvider {
  readonly model: string; // 取首个后端的 model 作为展示
  private readonly providers: readonly LLMProvider[];

  constructor(providers: readonly LLMProvider[]) {
    if (providers.length === 0) {
      throw new Error('LLMProviderRouter: 至少需要一个后端');
    }
    this.providers = providers;
    this.model = providers[0]?.model ?? '';
  }

  async chat(history: readonly Message[], options: ChatOptions = {}): Promise<ChatResponse> {
    let lastError: unknown;
    for (const provider of this.providers) {
      try {
        return await provider.chat(history, options);
      } catch (error: unknown) {
        lastError = error;
        diag('llm', `${provider.model} 调用失败，尝试下一个：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw lastError;
  }

  async *chatStream(
    history: readonly Message[],
    options: ChatOptions = {},
  ): AsyncGenerator<StreamChunk, void, undefined> {
    let lastError: unknown;
    for (const provider of this.providers) {
      let produced = false;
      try {
        for await (const chunk of provider.chatStream(history, options)) {
          produced = true;
          yield chunk;
        }
        return; // 本后端完整结束，不再切换
      } catch (error: unknown) {
        lastError = error;
        if (produced) {
          throw error; // 已产出增量，切换会造成重复输出，只能上抛
        }
        diag('llm', `${provider.model} 流式调用失败，尝试下一个：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw lastError;
  }
}
