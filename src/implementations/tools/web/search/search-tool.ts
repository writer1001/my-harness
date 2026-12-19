/**
 * search-tool.ts —— 面向模型的检索工具
 *
 * 它是能力三元组里的消费者，自己不实现任何检索逻辑，只把四件小事串起来：校验模型
 * 给的参数，先查本地缓存以免同一个查询词重复烧额度，把真正的检索委托给注入进来的后端，
 * 最后把规范化结果排版成模型好读的文本。
 *
 * 参数表里只放与后端无关的字段，比如查询词与结果条数。换一家检索供应商不动这里的
 * 契约，模型看到的东西因此始终一致。
 */
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../../utils/zod-to-schema.js';
import { ResponseCache } from '../../../cache/response-cache.js';
import { parseToolArgs } from '../../support/tool-args.js';
import { CallBudget } from '../../support/call-budget.js';
import { dedupeByUrl } from '../../../../utils/url-key.js';
import type { SearchProvider, SearchProviderResult } from './search-provider.js';

export const searchParameters = z.object({
  query: z.string().min(1).describe('搜索查询词，应简洁明确，包含关键实体和限定词'),
  max_results: z.number().int().min(1).max(10).default(5).describe('最多返回的结果数量，1-10，默认为 5'),
  use_cache: z.boolean().default(true).optional().describe('是否允许用本地缓存的旧结果；要拿最新消息传 false'),
});

export type SearchToolArgs = z.infer<typeof searchParameters>;

export interface SearchToolOptions {
  readonly provider: SearchProvider; // 依赖注入：具体后端由此塞入
  readonly cache?: ResponseCache;    // 检索结果缓存（省额度）；未开启则不传
  /** 单题内的真实检索次数上限（缺省 12；0=不限）；缓存命中不计数。 */
  readonly maxCalls?: number;
}

/** 单题检索的默认配额：比抓取宽，因为检索是发现入口、单次成本也低。 */
const DEFAULT_MAX_CALLS = 12;

export class SearchTool implements Tool {
  readonly name = 'web-search';
  // 纯只读：同轮相邻调用可并行执行（AgentLoop 按本声明分组，结果按调用序写回）。
  readonly concurrency = 'parallel' as const;
  readonly description = '在互联网上搜索相关信息，返回标题、链接和摘要。适用于查找最新资讯、官方文档、技术问题等。';
  // 将运行时类型校验器，变成发给模型的参数说明书
  readonly parameters: JSONSchema = zodSchemaToToolParameters(searchParameters);
  /**
   * Tool 契约截止（上限声明，不是承诺）：单后端 20s 超时 + 缓存读写余量。
   * 配了兜底链时实际收场更早——循环按 min(本值, toolTimeoutCapMs, 剩余预算) 掐，
   * 链里每家另受自身更紧的分钟级预算约束（见 search/factory.ts）。
   */
  readonly timeoutMs = 60_000;

  private readonly provider: SearchProvider;
  private readonly cache: ResponseCache | undefined;
  private readonly budget: CallBudget;
  constructor(options: SearchToolOptions) {
    this.provider = options.provider;
    this.cache = options.cache;
    this.budget = new CallBudget({
      limit: options.maxCalls ?? DEFAULT_MAX_CALLS,
      action: '检索',
      advice: '基于已取得的证据作答，或换用 web-fetch 直接打开已知来源',
    });
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    // ① 参数校验。
    const parsed = parseToolArgs(searchParameters, args);
    if (!parsed.ok) {return parsed;}

    const { query, max_results, use_cache = true } = parsed.data;

    // ② 缓存命中：同查询词同条数直接复用，不再烧 Tavily 额度。
    const cacheKey = this.cache !== undefined && use_cache
      ? ResponseCache.key('web-search', [query.trim().toLowerCase(), String(max_results)])
      : undefined;
    if (this.cache !== undefined && cacheKey !== undefined) {
      const hit = await this.cache.get(cacheKey);
      if (hit !== undefined) {return { ok: true, source: 'cache-fresh', data: `[本地缓存命中]\n${hit}` };}
    }

    const overBudget = this.budget.notice();
    if (overBudget !== undefined) {return { ok: false, errorKind: 'size', error: overBudget };}
    this.budget.consume();

    try {
      // ③ 委托：把参数传给后端（无外部信号就不带 signal，让 provider 用自身超时）。
      const result = await this.provider.search(query, {
        maxResults: max_results,
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
        // 把循环算好的绝对截止交给后端：兜底链据此判断剩余时间够不够再试一家。
        ...(context.deadlineAtMs !== undefined ? { deadlineAtMs: context.deadlineAtMs } : {}),
      });
      // ④ 排版成文本后返回成功，并写入缓存。
      const formatted = formatResults(result);
      if (this.cache !== undefined && cacheKey !== undefined) {
        await this.cache.set(cacheKey, `search: ${query}`, formatted);
      }
      return { ok: true, source: 'network', data: formatted };
    } catch (error: unknown) {
      // 超时/中止单独标注；其它失败带原因返回。
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return { ok: false, errorKind: 'timeout', error: 'Error: search timed out' };
      }
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, errorKind: 'network', error: `Error: ${reason}` };
    }
  }
}

/** 把规范化结果排版成模型可读的多行文本。 */
function formatResults(result: SearchProviderResult): string {
  // 同一页面常以不同写法被带出（#anchor、?utm_source=、显式默认端口）：按原始字符串
  // 判重等于没判，重复页会白占上下文并诱导模型重复抓取。
  const unique = dedupeByUrl(result.results, (item) => item.url);
  const lines: string[] = [`搜索结果: "${result.query}"${result.source !== undefined ? `（${result.source}）` : ''}`, '---'];

  for (const item of unique) {
    lines.push(`[${item.title}](${item.url})`); // Markdown 链接格式

    if (item.publishedDate !== undefined) {
      lines.push(`发布: ${item.publishedDate}`);
    }
    // 摘要超 300 字符截断，控 token。
    const snippet = item.snippet.length > 300
      ? `${item.snippet.slice(0, 300).trimEnd()}...`
      : item.snippet;
    lines.push(`  ${snippet.trim()}`);
    lines.push('');
  }

  if (result.answer !== undefined && result.answer.trim() !== '') {
    lines.push(`摘要答案: ${result.answer}`);
  }

  return lines.join('\n');
}
