/**
 * fetcher 模块的对外出口：页面取回通道抽象。
 *
 * 定位是"适配器用的程序接口"，与面向模型的工具（web-fetch / web-render）并列而非复用：
 * 前者要原始标记与元信息以便解析字段，后者要截断后的可读文本给人看。
 */
export { DESKTOP_CHROME_UA, DEFAULT_FETCH_TIMEOUT_MS, HttpFetcher, fetchTiered } from './fetcher.js';
export type {
  ContentPredicate, FetchChannel, FetchContent, FetchFailure, FetchOptions, FetchResult,
  HttpFetcherOptions, PageFetcher, TieredResult,
} from './fetcher.js';

export { BrowserFetcher } from './browser-fetcher.js';
export type { BrowserFetcherOptions } from './browser-fetcher.js';
