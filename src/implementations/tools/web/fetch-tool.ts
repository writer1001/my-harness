/**
 * fetch-tool.ts —— 网页/API 抓取工具
 *
 * 作用：按给定 URL 发 HTTP 请求，把响应体清洗成纯文本返回。
 * 关键设计点：响应截断（控 token）、可重试（限流/网关）、SSRF 防护集中在
 * safeFetch（协议 + 地址 + 重定向逐跳）；robots.txt 由装配层配置决定是否
 * 检查（respect 时：路径禁入则拒、Crawl-delay 同域节流；拉不到 fail-open）。
 */
import { Readability } from '@mozilla/readability';
import { load } from 'cheerio';
import { parseHTML } from 'linkedom';
import { z } from 'zod';
import type { JSONSchema, RobotsPolicyMode, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { cleanHtml } from './html-cleaner.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { truncateText } from '../../../utils/truncate.js';
import { parseToolArgs } from '../support/tool-args.js';
import { FetchPolicyError, safeFetch } from '../support/safe-fetch.js';
import { AGENT_UA, RobotsCache } from '../support/robots.js';
import { sleep } from '../../../utils/sleep.js';
import { isCacheableContentType, ResponseCache } from '../../cache/response-cache.js';

/** 参数 schema：url 必填，其余可选带默认。 */
export const fetchParameters = z.object({
  url: z.string().describe('待抓取的绝对 http(s) URL'),
  method: z.enum(['GET', 'HEAD']).describe('HTTP 方法；默认为 GET').optional(),
  headers: z.record(z.string(), z.string()).describe('额外的请求头，如 {"Accept": "text/html"}').optional(),
  /** 最大读取字符数，超出截断并标注；0 表示不截断。默认 5 万。 */
  max_chars: z.number().int().min(0).max(200_000).default(50_000).optional(),
  /** 读取窗口起点：跳过提取后正文的前 N 字符（翻页用）。只影响返回，不影响缓存内容（存全量）。 */
  offset: z.number().int().min(0).default(0).optional()
    .describe('从正文第 N 个字符开始返回（0=从头）；配合 max_chars 分段读长页，不影响本地缓存'),
  /** 可重试的 HTTP 状态码列表，默认空（不重试）。常见值 [429,502,503,504]。 */
  retry_on: z.array(z.number()).default([]).optional(),
  /** 是否允许命中本地缓存（默认 true）；要拿最新内容传 false。 */
  use_cache: z.boolean().default(true).optional(),
});

export type FetchToolArgs = z.infer<typeof fetchParameters>;

export interface FetchToolOptions {
  readonly timeoutMs?: number;      // 单次请求超时，默认 30 秒
  readonly fetchImpl?: typeof fetch; // 测试可注入 mock
  readonly maxRetries?: number;      // 最大重试次数，默认 0
  readonly retryDelayMs?: number;    // 初始退避间隔，默认 1000
  readonly robotsDefault?: RobotsPolicyMode; // 礼貌策略（装配层由 config crawl.robots 注入），默认 respect
  readonly allowPrivate?: boolean;   // 仅供测试本地服务器；对外装配不开放
  readonly cache?: ResponseCache;    // 文本响应磁盘缓存（装配层注入；未开启则不传）
}

export class FetchTool implements Tool {
  readonly name = 'web-fetch';
  readonly description = '抓取单个网页或 API 端点；网页自动提取正文，其余按纯文本返回，以控制 token 消耗。整站/多页用 web-crawl。';

  readonly parameters: JSONSchema = zodSchemaToToolParameters(fetchParameters);

  readonly timeoutMs: number;          // 单次请求超时（毫秒）
  private readonly doFetch: typeof fetch;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly robotsDefault: RobotsPolicyMode;
  private readonly allowPrivate: boolean;
  private readonly robots: RobotsCache;
  private readonly cache: ResponseCache | undefined;
  /** origin → 下次允许请求的时刻（Crawl-delay 节流；实例常驻登记簿，跨调用生效）。 */
  private readonly nextAllowedAt = new Map<string, number>();

  constructor(options: FetchToolOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.doFetch = options.fetchImpl ?? fetch;
    this.maxRetries = options.maxRetries ?? 0;
    this.retryDelayMs = options.retryDelayMs ?? 1_000;
    this.robotsDefault = options.robotsDefault ?? 'respect';
    this.allowPrivate = options.allowPrivate ?? false;
    this.robots = new RobotsCache({ fetchImpl: this.doFetch, allowPrivate: this.allowPrivate });
    this.cache = options.cache;
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    // 参数自校验（模型给的参数不可信）。
    const parsed = parseToolArgs(fetchParameters, args);
    if (!parsed.ok) {return parsed;}

    const { url, method = 'GET', headers, max_chars = 50_000, offset = 0, retry_on = [], use_cache = true } = parsed.data;

    // URL 校验（绝对性/协议/公网/重定向逐跳）集中在 safeFetch，不在此重复。
    // robots 检查先于一切网络动作（含缓存再验证）：礼貌开关由用户配置决定，模型不可翻转；
    // 也防被禁路径靠旧缓存绕开门。
    if (this.robotsDefault === 'respect' && URL.canParse(url)) {
      const originUrl = new URL(url);
      if (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') {
        const policy = await this.robots.policy(originUrl.origin);
        if (!policy.allowed(originUrl.pathname + originUrl.search)) {
          return { ok: false, error: `被 robots.txt 拒绝抓取：${url}（如需用站点请改用 web-search/web-crawl）` };
        }
        if (policy.crawlDelaySec !== undefined) {
          const last = this.nextAllowedAt.get(originUrl.origin) ?? 0;
          const now = Date.now();
          this.nextAllowedAt.set(originUrl.origin, Math.max(now, last) + policy.crawlDelaySec * 1_000);
          if (last > now) {await sleep(last - now);}
        }
      }
    }

    // 缓存查询在 robots 之后：新鲜命中不发网络；过期但有服务器指纹则带条件头再验证。
    // 仅 GET 参与（HEAD 结果与 GET 不同形）。
    const cacheKey = this.cache !== undefined && use_cache && method === 'GET'
      ? ResponseCache.key('web-fetch', [url, stableHeaders(headers)])
      : undefined;
    const stale = cacheKey !== undefined ? await this.cache!.entry(cacheKey) : undefined;
    if (stale !== undefined && stale.fresh) {
      return { ok: true, data: annotateHit(stale.body, max_chars, offset, '本地缓存命中') };
    }
    const conditional: Record<string, string> = {};
    if (stale?.etag !== undefined) {conditional['If-None-Match'] = stale.etag;}
    else if (stale?.lastModified !== undefined) {conditional['If-Modified-Since'] = stale.lastModified;}

    let attempt = 0;

    // 重试循环：只有 return 才能退出，故无「自然结束」的兜底死代码。
    for (;;) {
      try {
        const signal = AbortSignal.timeout(this.timeoutMs); // 每次现建超时信号，不留跨调用状态
        const response = await safeFetch(url, {
          method,
          headers: { 'User-Agent': AGENT_UA, ...headers, ...conditional },
          signal,
        }, this.doFetch, 5, this.allowPrivate);

        // 304：服务器确认内容未变——只花一个空头，刷新时间窗后复用旧副本。
        if (response.status === 304 && cacheKey !== undefined && stale !== undefined) {
          await this.cache!.touch(cacheKey);
          return { ok: true, data: annotateHit(stale.body, max_chars, offset, '缓存再验证命中(304)') };
        }

        // 状态码在可重试列表里 → 退避后重试；重试耗尽才真正失败。
        if (retry_on.includes(response.status)) {
          if (attempt < this.maxRetries) {
            await sleep(this.retryDelayMs * (attempt + 1)); // 线性退避：1s、2s、3s…
            attempt += 1;
            continue;
          }
          return { ok: false, error: `HTTP ${response.status} ${response.statusText}` };
        }

        // 其它非 2xx：不可重试，直接失败。
        if (!response.ok) {
          return { ok: false, error: `HTTP ${response.status} ${response.statusText}` };
        }

        // 成功：读 body → 按类型提取 → 超长截断 → 返回。
        const raw = await response.text();
        const contentType = response.headers.get('content-type') ?? '';
        const body = isHtmlContent(contentType, raw) ? extractReadableText(raw) : raw;

        const truncated = offset > 0
          ? `[偏移 ${offset}]（总长 ${body.length}）\n` + truncateText(body.slice(offset), max_chars)
          : truncateText(body, max_chars);

        // 只存文本类 2xx 正文（存提取后的结果，命中时零解析成本）；顺带记下服务器指纹。
        if (this.cache !== undefined && cacheKey !== undefined) {
          const etag = response.headers.get('etag') ?? undefined;
          const lastModified = response.headers.get('last-modified') ?? undefined;
          if (isCacheableContentType(contentType)) {
            await this.cache.set(cacheKey, url, body, {
              ...(etag !== undefined ? { etag } : {}),
              ...(lastModified !== undefined ? { lastModified } : {}),
            });
          }
        }

        return { ok: true, data: truncated };
      } catch (error: unknown) {
        // 安全策略拒绝：不是网络错误，原样回喂模型。
        if (error instanceof FetchPolicyError) {
          return { ok: false, error: error.message };
        }
        // 再验证请求失败但本地有旧副本：降级用旧内容（stale 优于无）。
        if (stale !== undefined && cacheKey !== undefined) {
          return { ok: true, data: annotateHit(stale.body, max_chars, offset, '再验证失败，返回本地旧副本') };
        }
        const reason = error instanceof Error ? error.message : String(error);

        // 超时/中止 → 可重试；其它（断网、DNS）→ 不重试，直接失败。
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
          if (attempt < this.maxRetries) {
            await sleep(this.retryDelayMs * (attempt + 1));
            attempt += 1;
            continue;
          }
          return { ok: false, error: `Network Error: request timed out after ${this.timeoutMs}ms` };
        }

        return { ok: false, error: `Network Error: ${reason}` };
      }
    }
  }
}

/** 请求头进缓存键前归一：同义头顺不同写法不该拆成多条缓存。 */
function stableHeaders(headers: Record<string, string> | undefined): string {
  if (headers === undefined) {return '';}
  return Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim()] as const)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/** 命中回喂时标明来源与上限内截断，让模型知道这是旧快照。 */
function annotateHit(body: string, maxChars: number, offset: number, label: string): string {
  const windowed = offset > 0 ? `[偏移 ${offset}]（总长 ${body.length}）\n` + truncateText(body.slice(offset), maxChars) : truncateText(body, maxChars);
  return `[${label}]\n${windowed}`;
}


/** 判断响应是否应走 HTML 正文提取。 */
function isHtmlContent(contentType: string, body: string): boolean {
  if (contentType.includes('text/html') || contentType.includes('application/xhtml')) {
    return true;
  }
  const trimmed = body.trimStart().toLowerCase();
  return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
}

/**
 * 用 readability 提取网页正文，再用 cheerio 转成带换行的纯文本。
 * 解析失败回退轻量正则清洗（cleanHtml），保证总有可返回的输出。
 */
export function extractReadableText(html: string): string {
  try {
    const { document } = parseHTML(html);
    const article = new Readability(document).parse();
    const content = article?.content ?? `<body>${document.body?.textContent ?? ''}</body>`;

    const $ = load(content);
    $('script, style, noscript').remove();
    return $('body')
      .text()
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } catch {
    return cleanHtml(html);
  }
}
