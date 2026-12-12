/**
 * sleep.ts —— 异步延迟（重试退避/爬取节流共用）
 *
 * 带 signal 时取消即提前返回：礼貌等待与退避都在挂钟预算之内，运行级取消若不能提前
 * 唤醒它们，工具就会在被 race 放弃后继续空睡。提前返回不等于"等待已完成"——调用方
 * 随后自会核对取消（fetch 信号已断，真实请求立即失败并走取消分支），这里的职责只是
 * "取消之后不再睡着"。
 */
import { aborted } from './abort.js';

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (aborted(signal)) {resolve(); return;}
    const onAbort = (): void => {clearTimeout(timer); resolve();};
    const timer = setTimeout(() => {signal?.removeEventListener('abort', onAbort); resolve();}, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
