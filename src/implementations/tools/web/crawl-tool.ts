/**
 * crawl-tool.ts —— 云端整站爬取
 *
 * 一次调用遍历整站。只取地址结构时走快而省的地图模式，要逐页正文时走抓取模式，
 * 后者的去重、深度广度控制、站点规则与正文清洗都在云端完成。单页交给 web-fetch，
 * 多页或整站才用它。
 *
 * 每页正文按字符数截断再拼进结果，用来约束一次注入的总量；响应回来先过形状校验，
 * 凭据缺失在构造期就失败，不让配置错误拖到对话中途才爆。
 */
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { truncateText } from '../../../utils/truncate.js';
import { parseToolArgs } from '../support/tool-args.js';
import { deadlineSignal } from '../support/safe-fetch.js';
import { MAX_API_BODY, MAX_ERROR_DETAIL, readCappedText } from '../support/safe-body.js';

/** 每页正文注入模型的最大字符数；整站结果靠它约束总 token 规模。 */
const MAX_PAGE_CHARS = 2_000;

/** 整站爬取的缺省总时限（毫秒）：也是 Tool.execute 的挂钟截止（Tool 契约）。 */
const DEFAULT_TIMEOUT_MS = 120_000;

export const crawlParameters = z.object({
  url: z.string().describe('站点根 URL（绝对 http(s)）'),
  mode: z.enum(['crawl', 'map']).default('crawl')
    .describe('map=仅返回站内 URL 清单（快、便宜，先探结构）；crawl=抓取各页正文'),
  max_depth: z.number().int().min(1).max(5).default(1).optional().describe('爬取深度，从 1 起步，越深越慢'),
  limit: z.number().int().min(1).max(100).default(20).optional().describe('最多返回页面数，默认 20'),
  select_paths: z.array(z.string()).optional().describe('只保留路径匹配这些正则的页面，如 ["/docs/.*"]'),
  exclude_paths: z.array(z.string()).optional().describe('排除路径匹配这些正则的页面，如 ["/admin/.*"]'),
  instructions: z.string().optional().describe('自然语言指令，让 crawl 聚焦相关页面（仅 crawl 模式，费用略增）'),
});

export type CrawlToolArgs = z.infer<typeof crawlParameters>;

export interface CrawlToolOptions {
  readonly apiKey: string;
  /** 整站爬取的总时限；单页耗时的默认值不适用。 */
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/** crawl 响应：results 为页面数组（Tavily 必返，缺失即视为形状错误）。 */
const crawlResponseSchema = z.object({
  results: z.array(z.object({
    url: z.string(),
    raw_content: z.string().nullable().optional(),
  })),
  failed: z.array(z.unknown()).optional(),
});

/** map 响应：results 为 URL 字符串数组（同上，必返）。 */
const mapResponseSchema = z.object({
  results: z.array(z.string()),
});

export class CrawlTool implements Tool {
  readonly name = 'web-crawl';
  readonly description =
    '爬取整站：mode=map 先取站内 URL 结构清单（推荐第一步），mode=crawl 批量抓页面正文'
    + '（自动去重、遵循 robots、正文已清洗）。单页内容请改用 web-fetch 更省。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(crawlParameters);
  readonly timeoutMs: number;

  private readonly apiKey: string;
  private readonly doFetch: typeof fetch;

  constructor(options: CrawlToolOptions) {
    // 缺 Key 立即失败（fail-loud），不留到场次运行。
    if (options.apiKey.trim() === '') {
      throw new Error('配置错误：web-crawl 需要 search.apiKey（Tavily，与 web-search 共用）');
    }
    this.apiKey = options.apiKey;
    // 本值即 Tool.execute 的挂钟截止（Tool 契约）；内部 fetch 信号用同值——先到期的是
    // 带错误文案的 fetch abort，编排层 race 只做"工具不自律"时的兜底。
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.doFetch = options.fetchImpl ?? fetch;
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(crawlParameters, args);
    if (!parsed.ok) {return parsed;}
    const { url, mode, max_depth = 1, limit = 20, select_paths, exclude_paths, instructions } = parsed.data;

    const body = JSON.stringify({
      url,
      max_depth,
      limit,
      ...(select_paths !== undefined ? { select_paths } : {}),
      ...(exclude_paths !== undefined ? { exclude_paths } : {}),
      ...(mode === 'crawl' && instructions !== undefined ? { instructions } : {}),
    });

    try {
      const response = await this.doFetch(`https://api.tavily.com/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body,
        signal: deadlineSignal(this.timeoutMs, context.signal),
      });

      if (!response.ok) {
        const detail = await readCappedText(response, MAX_ERROR_DETAIL);
        return { ok: false, error: `Crawl API 错误 ${response.status}: ${(detail.ok ? detail.text : '').slice(0, 300)}` };
      }

      const bodyRead = await readCappedText(response, MAX_API_BODY);
      if (!bodyRead.ok) {return { ok: false, error: bodyRead.error };}
      const raw: unknown = JSON.parse(bodyRead.text);
      return mode === 'map'
        ? formatMap(url, limit, raw)
        : formatCrawl(url, max_depth, limit, raw);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Crawl Error: ${reason}` };
    }
  }
}

function formatMap(url: string, limit: number, raw: unknown): ToolResult {
  const parsed = mapResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: `意外的 map 响应形状: ${parsed.error.message}` };
  }
  const urls = parsed.data.results;
  if (urls.length === 0) {
    return { ok: true, data: `map "${url}" 未发现任何链接（站点可能禁止爬取或为单页）` };
  }
  const shown = urls.slice(0, limit);
  const lines = [`站点结构 "${url}"（${urls.length} 个 URL${urls.length > shown.length ? `，显示前 ${shown.length}` : ''}）：`, '---'];
  for (const link of shown) {lines.push(`- ${link}`);}
  lines.push('', '提示：挑出目标路径后用 mode=crawl（配 select_paths）抓正文。');
  return { ok: true, data: lines.join('\n') };
}

function formatCrawl(url: string, maxDepth: number, limit: number, raw: unknown): ToolResult {
  const parsed = crawlResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: `意外的 crawl 响应形状: ${parsed.error.message}` };
  }
  const pages = parsed.data.results;
  if (pages.length === 0) {
    return { ok: true, data: `crawl "${url}" 未抓到任何页面` };
  }

  const lines = [`整站爬取 "${url}"（depth=${maxDepth}, limit=${limit}）共 ${pages.length} 页：`];
  let index = 0;
  for (const page of pages) {
    index += 1;
    lines.push('', `===== [${index}] ${page.url} =====`);
    const content = page.raw_content ?? '';
    lines.push(truncateText(content, MAX_PAGE_CHARS, '本页已截断'));
  }
  const failedCount = parsed.data.failed?.length ?? 0;
  if (failedCount > 0) {
    lines.push('', `（另有 ${failedCount} 页抓取失败）`);
  }
  return { ok: true, data: lines.join('\n') };
}
