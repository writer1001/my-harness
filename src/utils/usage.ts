/**
 * usage.ts —— token 用量累积
 *
 * 解决的问题：循环多轮与上下文压缩的用量需合并统计，把两段用量求和抽成共享纯函数，
 * 供 agent-loop 与 main 装配层复用。
 */
import type { TokenUsage } from '../types/index.js';

/** 累积两段用量：a 可为空（首段），b 始终计入。 */
export function addUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  if (a === undefined) {return b;}
  const cachedTokens = a.cachedTokens !== undefined || b.cachedTokens !== undefined
    ? (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0)
    : undefined;
  const cacheCreationTokens = a.cacheCreationTokens !== undefined || b.cacheCreationTokens !== undefined
    ? (a.cacheCreationTokens ?? 0) + (b.cacheCreationTokens ?? 0)
    : undefined;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
  };
}

/** 合并两段用量：任一侧可空（如某阶段无 usage），双空保持 undefined，不伪造零值。 */
export function mergeUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (a === undefined) {return b;}
  if (b === undefined) {return a;}
  return addUsage(a, b);
}
