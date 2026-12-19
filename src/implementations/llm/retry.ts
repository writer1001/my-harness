/**
 * retry.ts —— 模型请求的可重试判定与退避
 *
 * 解决的问题：限时评测里每题是独立进程，一次网关抖动（502/429/连接被重置）当前会直接
 * 结束本轮并交出零分，而这类故障重试一次多半就好了。判定与退避集中在这里，各 provider
 * 只调用，不各写一份——重试口径分叉比没有重试更难查。
 *
 * 判据只认"换个时机再问一次可能就好"的故障：网络层失败与 408/429/5xx。鉴权错、参数错、
 * 模型调用上限这类 4xx 重试一百次也是同样的结果，只会把预算耗在必然失败的请求上。
 */
import { aborted } from '../../utils/abort.js';

/** 值得重试的 HTTP 状态：请求超时、限流、网关与服务端故障。 */
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

/** 底层网络故障的文本特征（fetch 抛错时不带状态码，只能看名字与消息）。 */
const NETWORK_FAILURE = /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network error|terminated/i;

/** 退避基数（毫秒）：第 n 次重试等 base×2^(n-1)，再叠加抖动。 */
const BASE_DELAY_MS = 500;
/** 单次等待上限：Retry-After 说要等一分钟时照等会吃掉整题预算。 */
const MAX_DELAY_MS = 8_000;

export interface RetryPolicy {
  /** 额外尝试次数（不含首发）；0 = 不重试。 */
  readonly maxRetries: number;
  /** 外部取消信号：已触发即不再等待也不再重试。 */
  readonly signal?: AbortSignal;
}

/** 响应是否值得重试：只看状态码，不读体（体留给调用方拼错误文案）。 */
export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status);
}

/**
 * 抛出的错误是否值得重试。
 * 取消优先于一切：它是"我们主动停手"，不是"网络坏了"，重试会违背取消语义。
 */
export function isRetryableError(error: unknown, signal?: AbortSignal): boolean {
  if (aborted(signal)) {return false;}
  if (!(error instanceof Error)) {return false;}
  const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause;
  return NETWORK_FAILURE.test(`${error.name} ${error.message} ${cause?.code ?? ''} ${cause?.message ?? ''}`);
}

/**
 * 第 attempt 次（从 0 起）重试前该等多久。
 * 指数退避 + 抖动避免多进程同时撞上同一台恢复中的网关；Retry-After 是服务端的明确要求，
 * 取它与退避的较大值，但不越过 MAX_DELAY_MS——那通常意味着该放弃而不是干等。
 */
export function retryDelayMs(attempt: number, retryAfterHeader?: string | null): number {
  const backoff = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);
  const jitter = Math.floor(Math.random() * (backoff / 2));
  const asked = retryAfterHeader === undefined || retryAfterHeader === null ? 0 : parseRetryAfter(retryAfterHeader);
  return Math.min(MAX_DELAY_MS, Math.max(backoff + jitter, asked));
}

/** Retry-After 的两种合法写法：秒数，或 HTTP 日期。解析不了即 0。 */
export function parseRetryAfter(header: string): number {
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {return Number(trimmed) * 1_000;}
  const when = Date.parse(trimmed);
  return Number.isNaN(when) ? 0 : Math.max(0, when - Date.now());
}

/**
 * 带重试的 fetch：网络故障与可重试状态码按退避重发，返回首个成功（或最后一个失败）响应。
 *
 * 三家方言共用这一个循环，重试口径才不会分叉。失败响应要被读空体再丢，连接才回池；
 * 但读体只是丢弃，不做任何内容判定——判据只在状态码里，响应体留给调用方拼错误文案。
 * 流式方言只能用它拿到响应头，拿到可读 body 后的中途失败不重试（否则重复吐增量）。
 *
 * @param doFetch - 可注入的 fetch 实现。
 * @param url - 请求地址。
 * @param init - 请求参数（signal 也在其中，取消时不重试）。
 * @param maxRetries - 额外尝试次数。
 */
export async function fetchWithRetry(
  doFetch: typeof fetch, url: string | URL, init: RequestInit, maxRetries: number,
): Promise<Response> {
  const signal = init.signal ?? undefined;
  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      response = await doFetch(url, init);
    } catch (error: unknown) {
      if (attempt < maxRetries && isRetryableError(error, signal)) {
        await waitBeforeRetry(retryDelayMs(attempt), signal);
        continue;
      }
      throw error;
    }

    if (response.ok) {return response;}
    if (attempt < maxRetries && isRetryableStatus(response.status)) {
      await response.text().catch(() => ''); // 先读空失败响应，连接回池再等待
      await waitBeforeRetry(retryDelayMs(attempt, response.headers.get('retry-after')), signal);
      continue;
    }
    return response; // 不可重试或已耗尽：原样交回，由调用方按方言拼错误文案
  }
}

/** 等到点或被取消；取消时抛错，由调用方按取消语义收场。 */
export async function waitBeforeRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {return;}
  if (aborted(signal)) {throw new Error('重试等待被取消');}
  await new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('重试等待被取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
