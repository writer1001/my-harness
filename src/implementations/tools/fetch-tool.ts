/**
 * fetch-tool.ts —— 网页/API 抓取工具
 *
 * 作用：按给定 URL 发 HTTP 请求，把响应体清洗成纯文本返回。
 * 关键设计点：响应截断（控 token）、可重试（限流/网关）、SSRF 防护（协议 + 地址双重）。
 */
import { Readability } from '@mozilla/readability';
import { load } from 'cheerio';
import { parseHTML } from 'linkedom';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../types/index.js';
import { cleanHtml } from '../../utils/html-cleaner.js';
import { isPrivateTarget } from '../../utils/private-ip.js';
import { zodSchemaToToolParameters } from '../../utils/zod-to-schema.js';

/** 参数 schema：url 必填，其余可选带默认。 */
export const fetchToolParameters = z.object({
  url: z.string().describe('待抓取的绝对 http(s) URL'),
  method: z.enum(['GET', 'HEAD']).describe('HTTP 方法；默认为 GET').optional(),
  headers: z.record(z.string(), z.string()).describe('额外的请求头，如 {"Accept": "text/html"}').optional(),
  /** 最大读取字符数，超出截断并标注；0 表示不截断。默认 5 万。 */
  max_chars: z.number().int().min(0).max(200_000).default(50_000).optional(),
  /** 可重试的 HTTP 状态码列表，默认空（不重试）。常见值 [429,502,503,504]。 */
  retry_on: z.array(z.number()).default([]).optional(),
});

export type FetchToolArgs = z.infer<typeof fetchToolParameters>;

export interface FetchToolOptions {
  readonly timeoutMs?: number;      // 单次请求超时，默认 30 秒
  readonly fetchImpl?: typeof fetch; // 测试可注入 mock
  readonly maxRetries?: number;      // 最大重试次数，默认 0
  readonly retryDelayMs?: number;    // 初始退避间隔，默认 1000
}

export class FetchTool implements Tool {
  readonly name = 'web-fetch';
  readonly description = '抓取网页或 API 端点；网页自动提取正文，其余按纯文本返回，以控制 token 消耗。';


  readonly parameters: JSONSchema = zodSchemaToToolParameters(fetchToolParameters);

  readonly timeoutMs: number;          // 单次请求超时（毫秒）
  private readonly doFetch: typeof fetch;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;

  constructor(options: FetchToolOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.doFetch = options.fetchImpl ?? fetch;
    this.maxRetries = options.maxRetries ?? 0;
    this.retryDelayMs = options.retryDelayMs ?? 1_000;
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    // ① 参数自校验（模型给的参数不可信）。
    const parsed = fetchToolParameters.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };
    }

    const { url, method = 'GET', headers, max_chars = 50_000, retry_on = [] } = parsed.data;

    // ② 先验 URL：必须是「绝对 URL」。
    if (!URL.canParse(url)) {
      return { ok: false, error: 'Invalid arguments: url must be an absolute URL' };
    }
    const target = new URL(url);

    // ③ SSRF 防护一：只许 http/https，挡掉 file:/ftp:/data: 等。
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return { ok: false, error: `Invalid arguments: unsupported protocol "${target.protocol}"` };
    }

    // ④ SSRF 防护二：拦截本机/内网/保留地址（含域名解析后的地址）。
    if (await isPrivateTarget(target.hostname)) {
      return { ok: false, error: 'Invalid arguments: requests to localhost or private networks are not allowed' };
    }

    let attempt = 0;

    // ⑤ 重试循环：只有 return 才能退出，故无「自然结束」的兜底死代码。
    for (;;) {
      try {
        const signal = AbortSignal.timeout(this.timeoutMs); // 每次现建超时信号，不留跨调用状态
        const response = await this.doFetch(url, {
          method,
          ...(headers !== undefined ? { headers } : {}),
          redirect: 'follow',
          signal,
        });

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

        const truncated = body.length > max_chars && max_chars > 0
          ? body.slice(0, max_chars) + `\n[已截断，超出 ${body.length - max_chars} 字符]`
          : body;

        return { ok: true, data: truncated };
      } catch (error: unknown) {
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

/** 异步延迟，用于重试退避。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
