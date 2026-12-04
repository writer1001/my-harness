/**
 * usage.ts —— token 用量累积
 *
 * 解决的问题：循环多轮与上下文压缩的用量需合并统计，把「两段用量求和」抽成共享纯函数，
 * 供 agent-loop 与 main 装配层复用。
 */
import type { TokenUsage } from '../types/index.js';

/** 累积两段用量：a 可为空（首段），b 始终计入。 */
export function addUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  if (a === undefined) {return b;}
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

/** 合并两段用量：任一侧可空（如某阶段无 usage），双空保持 undefined，不伪造零值。 */
export function mergeUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (a === undefined) {return b;}
  if (b === undefined) {return a;}
  return addUsage(a, b);
}
