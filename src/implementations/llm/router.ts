/**
 * router.ts —— 多后端故障转移
 *
 * 实现同一个 Provider 契约，内部按配置顺序持有若干后端。当前后端网络错误、非 2xx
 * 或缺凭据时换下一个，全部失败才抛最后一个错误。流式调用一旦开始吐出内容就不再
 * 切换——中途换后端会让用户看到重复输出，宁可报错也不重复。
 */
import type { ChatOptions, ChatResponse, LLMProvider, Message, StreamChunk } from '../../types/index.js';
import { aborted } from '../../utils/abort.js';
import { annotateNetworkError } from '../../utils/net-error.js';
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
      // 取消信号已起效就不再碰任何后端：signal 对所有后端同样生效，轮换只是白烧
      // 几次调用与日志。"调用方停手了"与"这个后端坏了"是两件事。
      if (aborted(options.signal)) {throw new Error('LLM 调用已取消');}
      try {
        return await provider.chat(history, options);
      } catch (error: unknown) {
        if (aborted(options.signal)) {throw error;}
        lastError = error;
        diag('llm', `${provider.model} 调用失败，尝试下一个：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // 全线失败才补强：连接类失败且环境里有代理时，让最终异常自带"可能是代理没在跑"。
    throw annotateNetworkError(lastError);
  }

  async *chatStream(
    history: readonly Message[],
    options: ChatOptions = {},
  ): AsyncGenerator<StreamChunk, void, undefined> {
    let lastError: unknown;
    for (const provider of this.providers) {
      let produced = false;
      if (aborted(options.signal)) {throw new Error('LLM 调用已取消');}
      try {
        for await (const chunk of provider.chatStream(history, options)) {
          produced = true;
          yield chunk;
        }
        return; // 本后端完整结束，不再切换
      } catch (error: unknown) {
        if (aborted(options.signal)) {throw error;}
        lastError = error;
        if (produced) {
          throw annotateNetworkError(error); // 已产出增量，切换会造成重复输出，只能上抛
        }
        diag('llm', `${provider.model} 流式调用失败，尝试下一个：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw annotateNetworkError(lastError);
  }
}
