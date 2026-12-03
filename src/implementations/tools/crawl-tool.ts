/**
 * crawl-tool.ts —— 整站爬取工具（Tavily crawl / map）
 *
 * 作用：一次调用遍历整站——map 模式只回站点的 URL 结构清单（快、便宜，适合先看
 * 地图），crawl 模式逐页抓正文（去重、深度广度、robots、正文清洗均在云端完成）。
 * 与 web-fetch 的分工：单页用 web-fetch，多页/整站用 web-crawl。
 * 关键设计点：每页正文按字符数截断（控上下文）、结果用 Zod 校验 wire 形状、缺 Key 构造期 fail-fast。
 */
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../types/index.js';
import { zodSchemaToToolParameters } from '../../utils/zod-to-schema.js';

/** 每页正文注入模型的最大字符数；整站结果靠它约束总 token 规模。 */
const MAX_PAGE_CHARS = 2_000;

export const crawlToolParameters = z.object({
  url: z.string().describe('站点根 URL（绝对 http(s)）'),
  mode: z.enum(['crawl', 'map']).default('crawl')
    .describe('map=仅返回站内 URL 清单（快、便宜，先探结构）；crawl=抓取各页正文'),
  max_depth: z.number().int().min(1).max(5).default(1).optional().describe('爬取深度，从 1 起步，越深越慢'),
  limit: z.number().int().min(1).max(100).default(20).optional().describe('最多返回页面数，默认 20'),
  select_paths: z.array(z.string()).optional().describe('只保留路径匹配这些正则的页面，如 ["/docs/.*"]'),
  exclude_paths: z.array(z.string()).optional().describe('排除路径匹配这些正则的页面，如 ["/admin/.*"]'),
  instructions: z.string().optional().describe('自然语言指令，让 crawl 聚焦相关页面（仅 crawl 模式，费用略增）'),
});

export type TavilyCrawlToolArgs = z.infer<typeof crawlToolParameters>;

export interface TavilyCrawlToolOptions {
  readonly apiKey: string;
  readonly timeoutMs?: number;      // 整站爬取耗时远超单页，默认 90 秒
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

export class TavilyCrawlTool implements Tool {
  readonly name = 'web-crawl';
  readonly description =
    '爬取整站：mode=map 先取站内 URL 结构清单（推荐第一步），mode=crawl 批量抓页面正文'
    + '（自动去重、遵循 robots、正文已清洗）。单页内容请改用 web-fetch 更省。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(crawlToolParameters);
  readonly timeoutMs: number;

  private readonly apiKey: string;
  private readonly doFetch: typeof fetch;

  constructor(options: TavilyCrawlToolOptions) {
    // 缺 Key 立即失败（fail-loud），不留到场次运行。
    if (options.apiKey.trim() === '') {
      throw new Error('配置错误：web-crawl 需要 search.apiKey（Tavily，与 web-search 共用）');
    }
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 90_000;
    this.doFetch = options.fetchImpl ?? fetch;
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = crawlToolParameters.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };
    }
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
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        return { ok: false, error: `Crawl API 错误 ${response.status}: ${detail.slice(0, 300)}` };
      }

      const raw: unknown = await response.json();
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
    lines.push(content.length > MAX_PAGE_CHARS
      ? content.slice(0, MAX_PAGE_CHARS) + `\n[本页已截断，超出 ${content.length - MAX_PAGE_CHARS} 字符]`
      : content);
  }
  const failedCount = parsed.data.failed?.length ?? 0;
  if (failedCount > 0) {
    lines.push('', `（另有 ${failedCount} 页抓取失败）`);
  }
  return { ok: true, data: lines.join('\n') };
}