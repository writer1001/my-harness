/**
 * fetcher.ts —— 页面取回契约（能力三元组的第四例）
 *
 * 定义契约、提供实现、消费能力三段分离，与检索供应商同构。动机是平台适配器需要一个
 * **程序接口**而不是工具接口：现有的 web-fetch / web-render 面向模型，产出是给人读的
 * 截断文本；适配器要的是原始标记、终态 URL、状态码，好拿选择器或正则去解析字段。
 * 两条需求放在同一层，就会互相将就出错误形状，所以分层。
 *
 * 通道分两级，成本差一个量级：
 *   http     一次取回，走 safeFetch（逐跳 SSRF、协议白名单、体积闸门、浏览态）；
 *   browser  起一个无头浏览器，秒级开销与数个至数十个子请求。
 * 升级与否不靠猜"这页像不像空壳"——那判断脆弱且看不见。这里交给消费者给出的**谓词**：
 * 适配器知道"什么才算拿到了我要的东西"（比如标记里出现某个状态对象），由它决定继续还是升级。
 * 于是自动降级是有依据的，且每一次升级都可解释。
 */
import { safeFetch } from '../tools/support/safe-fetch.js';
import { MAX_TEXT_BODY, readCappedText } from '../tools/support/safe-body.js';
import type { SiteSession } from '../tools/support/site-session.js';

/** 取回通道，也是成本档：诊断与升级决策都用它标注。 */
export type FetchChannel = 'http' | 'browser';

/** 一次成功取回：原始标记 + 判据所需的元信息。 */
export interface FetchContent {
  readonly ok: true;
  readonly status: number;
  /** 跟完重定向后的终点；判断"是否被踢到登录页"要看它，不看请求 URL。 */
  readonly finalUrl: string;
  readonly body: string;
  readonly contentType: string;
  /** 实际由哪条通道取得。 */
  readonly channel: FetchChannel;
}

export interface FetchFailure {
  readonly ok: false;
  readonly error: string;
  readonly status?: number;
  readonly channel?: FetchChannel;
}

export type FetchResult = FetchContent | FetchFailure;

export interface FetchOptions {
  readonly signal?: AbortSignal;
  readonly referer?: string;
  /** 追加请求头（站点常校验 UA 与来源）。 */
  readonly headers?: Record<string, string>;
  /** 单次取回挂钟；0 或省略表示不设自身超时（仍受运行级取消支配）。 */
  readonly timeoutMs?: number;
}

/** 一条取回通路。实现必须无每次调用的业务状态（实例可跨调用复用）。 */
export interface PageFetcher {
  readonly channel: FetchChannel;
  fetch(url: string, options?: FetchOptions): Promise<FetchResult>;
  /** 释放底层资源（浏览器进程等）；无资源的实现给空操作。 */
  close(): Promise<void>;
}

/** 判定"这一级是否已经够用"。返回 false 才会升级到下一级通道。 */
export type ContentPredicate = (content: FetchContent) => boolean;

/**
 * 逐级取回：按数组顺序尝试，第一个满足 `usable` 的结果即返回。
 *
 * 现状如实说：重通道（BrowserFetcher）已实现并已共用渲染工具的安全策略，但
 * `fetchTiered` 本身还没有生产消费者——第一个适配器只用单级轻通道。它是为第二个
 * 站点准备的形状，而不是已验证的机制；接入时若发现谓词式升级不好用，应当改契约而非迁就。
 *
 * 全部用尽仍不满足时返回**最后一次的失败**；若各级都只是"内容不合用"而非取回失败，
 * 则返回最后一级拿到的内容并附注——适配器拿到它仍能自行判断（比如给出"页面是空壳"的
 * 明确诊断），静默报错比交出那个不合用的结果更难排查。
 *
 * 失败诊断按层级累积（`tried`），让"浏览器也救不了"与"浏览器没试过"这两种情形可区分。
 */
/**
 * 逐级结果 = 取回结果 + 走过的通道记录。写成两个分支而不是 extends 联合类型，
 * 是为了让 ok 作为判别字段继续有效（合并成一行会让 .body/.error 全部收窄失败）。
 */
export type TieredResult =
  | (FetchContent & { readonly tried: readonly FetchChannel[] })
  | (FetchFailure & { readonly tried: readonly FetchChannel[] });

export async function fetchTiered(
  tiers: readonly PageFetcher[],
  url: string,
  usable: ContentPredicate,
  options: FetchOptions = {},
): Promise<TieredResult> {
  const tried: FetchChannel[] = [];
  let lastFailure: FetchFailure | undefined;
  let lastContent: FetchContent | undefined;

  for (const tier of tiers) {
    if (options.signal?.aborted === true) {
      return { ok: false, error: '取回已取消', tried, channel: tier.channel };
    }
    const result = await tier.fetch(url, options);
    tried.push(tier.channel);
    if (!result.ok) {
      lastFailure = result;
      continue;
    }
    if (usable(result)) {return { ...result, tried };}
    lastContent = result;
    lastFailure = undefined;
  }

  if (lastFailure !== undefined) {return { ...lastFailure, tried };}
  // 只有"内容不合用"这一种结局：把最后一级结果交回去，由适配器决定怎么解释。
  return lastContent !== undefined ? { ...lastContent, tried } : { ok: false, error: '未配置任何取回通道', tried };
}

/** 桌面 Chrome UA：默认 UA 带 HeadlessChrome，会被部分站点降级或拦截。 */
export const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface HttpFetcherOptions {
  /** 缺省不带浏览态：部分站点对带游客 cookie 的接口请求反而加强风控（见 docs/measurements.md）。 */
  readonly session?: SiteSession;
  readonly fetchImpl?: typeof fetch;
  /** 与工具侧同口径：已知走代理时 SSRF 只按字面量判。 */
  readonly viaProxy?: boolean;
  readonly allowPrivate?: boolean;
  readonly maxBytes?: number;
  readonly defaultTimeoutMs?: number;
}

/** HTTP 通道：一次请求一次读体，安全策略全部复用 safeFetch。 */
export class HttpFetcher implements PageFetcher {
  readonly channel = 'http' as const;

  private readonly options: HttpFetcherOptions;

  constructor(options: HttpFetcherOptions = {}) {
    this.options = options;
  }

  async fetch(url: string, options: FetchOptions = {}): Promise<FetchResult> {
    const timeoutMs = options.timeoutMs ?? this.options.defaultTimeoutMs ?? 20_000;
    try {
      const response = await safeFetch(url, {
        method: 'GET',
        headers: {
          'User-Agent': DESKTOP_CHROME_UA,
          Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          ...(options.referer !== undefined ? { Referer: options.referer } : {}),
          ...options.headers,
        },
        signal: deadlineOf(timeoutMs, options.signal),
      }, {
        ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.session !== undefined ? { session: this.options.session } : {}),
        ...(this.options.viaProxy !== undefined ? { viaProxy: this.options.viaProxy } : {}),
        ...(this.options.allowPrivate !== undefined ? { allowPrivate: this.options.allowPrivate } : {}),
      });

      const read = await readCappedText(response, this.options.maxBytes ?? MAX_TEXT_BODY);
      if (!read.ok) {return { ok: false, error: read.error, status: response.status, channel: this.channel };}
      return {
        ok: true,
        status: response.status,
        finalUrl: response.url !== '' ? response.url : url,
        body: read.text,
        contentType: response.headers.get('content-type') ?? '',
        channel: this.channel,
      };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: reason, channel: this.channel };
    }
  }

  async close(): Promise<void> {/* 无常驻资源 */}
}

/** 自身超时叠加外层取消；与工具的 deadlineSignal 同语义（此处避免工具层反向依赖）。 */
function deadlineOf(timeoutMs: number, outer?: AbortSignal): AbortSignal {
  const inner = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  if (inner !== undefined && outer !== undefined) {return AbortSignal.any([inner, outer]);}
  return inner ?? outer ?? new AbortController().signal;
}
