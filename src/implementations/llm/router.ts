/**
 * router.ts —— 多后端故障转移（含失败冷却）
 *
 * 实现同一个 Provider 契约，内部按配置顺序持有若干后端。当前后端网络错误、非 2xx
 * 或缺凭据时换下一个，全部失败才抛最后一个错误。流式调用一旦开始吐出内容就不再
 * 切换——中途换后端会让用户看到重复输出，宁可报错也不重复。
 *
 * 冷却：某后端失败后记一个短窗口，窗口内的后续调用把仍在冷却的后端排到末尾。
 * 否则首选后端持续故障时，每一轮 LLM 调用都要先白烧一次必然失败的请求（延迟 + 费用）。
 * 冷却中的后端并未出局，仍作为兜底参与本轮尝试，因此"全部失败抛最后一个错误"的
 * 终局不变；窗口过期自然恢复原位。这是纯内部调度状态，不触碰发给模型的任何内容，
 * 也不影响前缀缓存。
 */
import type { ChatOptions, ChatResponse, LLMProvider, Message, StreamChunk } from '../../types/index.js';
import { aborted } from '../../utils/abort.js';
import { annotateNetworkError } from '../../utils/net-error.js';
import { diag } from '../../utils/logger.js';

/** 冷却窗口：缺省 30 秒；0 = 关闭（退回"每轮从头试"的旧行为）。 */
const DEFAULT_COOLDOWN_MS = 30_000;

export interface LLMProviderRouterOptions {
  readonly cooldownMs?: number;
  readonly now?: () => number; // 测试注入时钟；生产用 Date.now
}

/** 一次尝试的候选：带原始下标，失败时据此记冷却。 */
interface Attempt { readonly provider: LLMProvider; readonly index: number }

export class LLMProviderRouter implements LLMProvider {
  readonly model: string; // 取首个后端的 model 作为展示
  private readonly providers: readonly LLMProvider[];
  private readonly cooldownMs: number;
  private readonly now: () => number;
  /** 后端下标 → 最近一次失败时刻。只记下标，不拿 provider 引用做 key。 */
  private readonly failedAt = new Map<number, number>();

  constructor(providers: readonly LLMProvider[], options: LLMProviderRouterOptions = {}) {
    if (providers.length === 0) {
      throw new Error('LLMProviderRouter: 至少需要一个后端');
    }
    this.providers = providers;
    this.model = providers[0]?.model ?? '';
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * 本轮尝试序：未冷却的按原序在前，冷却中的按原序在后（仍参与兜底）。
   * 顺带清掉已过期的项，Map 不会随长期运行无限增长。
   */
  private attempts(): readonly Attempt[] {
    const all = this.providers.map((provider, index): Attempt => ({ provider, index }));
    if (this.cooldownMs <= 0 || this.failedAt.size === 0) {return all;}
    const now = this.now();
    for (const [index, at] of this.failedAt) {
      if (now - at >= this.cooldownMs) {this.failedAt.delete(index);}
    }
    if (this.failedAt.size === 0) {return all;}
    return [...all.filter((a) => !this.failedAt.has(a.index)), ...all.filter((a) => this.failedAt.has(a.index))];
  }

  private markFailed(attempt: Attempt): void {
    if (this.cooldownMs <= 0) {return;}
    const first = !this.failedAt.has(attempt.index);
    this.failedAt.set(attempt.index, this.now());
    if (first) {
      diag('llm', `${attempt.provider.model} 失败，冷却 ${this.cooldownMs}ms 内后续调用改从其它后端起步`);
    }
  }

  /** 只清该后端自己的冷却：另一个后端成功并不能证明它恢复了。 */
  private markSucceeded(attempt: Attempt): void {
    this.failedAt.delete(attempt.index);
  }

  async chat(history: readonly Message[], options: ChatOptions = {}): Promise<ChatResponse> {
    let lastError: unknown;
    for (const attempt of this.attempts()) {
      // 取消信号已起效就不再碰任何后端：signal 对所有后端同样生效，轮换只是白烧
      // 几次调用与日志。"调用方停手了"与"这个后端坏了"是两件事。
      if (aborted(options.signal)) {throw new Error('LLM 调用已取消');}
      try {
        const response = await attempt.provider.chat(history, options);
        this.markSucceeded(attempt);
        return response;
      } catch (error: unknown) {
        if (aborted(options.signal)) {throw error;}
        this.markFailed(attempt);
        lastError = error;
        diag('llm', `${attempt.provider.model} 调用失败，尝试下一个：${error instanceof Error ? error.message : String(error)}`);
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
    for (const attempt of this.attempts()) {
      let produced = false;
      if (aborted(options.signal)) {throw new Error('LLM 调用已取消');}
      try {
        for await (const chunk of attempt.provider.chatStream(history, options)) {
          produced = true;
          yield chunk;
        }
        this.markSucceeded(attempt);
        return; // 本后端完整结束，不再切换
      } catch (error: unknown) {
        if (aborted(options.signal)) {throw error;}
        this.markFailed(attempt);
        lastError = error;
        if (produced) {
          throw annotateNetworkError(error); // 已产出增量，切换会造成重复输出，只能上抛
        }
        diag('llm', `${attempt.provider.model} 流式调用失败，尝试下一个：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw annotateNetworkError(lastError);
  }
}
