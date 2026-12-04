/**
 * sleep.ts —— 异步延迟（重试退避/爬取节流共用）
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
