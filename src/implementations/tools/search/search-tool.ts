/**
 * search-tool.ts —— 面向模型的检索工具（能力三元组之"消费者"）
 *
 * 它不实现检索逻辑，只做三件事（+一个可选缓存）：
 *   1. 用 Zod 校验模型给的参数；
 *   2. 先查本地缓存（同查询词不重复烧 API 额度）；
 *   3. 把参数委托给注入进来的 SearchProvider；
 *   4. 把规范化结果排版成模型可读文本。
 * 参数 schema 只含后端无关字段（query / max_results），换后端不影响模型契约。
 */
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { ResponseCache } from '../../cache/response-cache.js';
import type { SearchProvider, SearchProviderResult } from './search-provider.js';

export const searchToolParameters = z.object({
  query: z.string().min(1).describe('搜索查询词，应简洁明确，包含关键实体和限定词'),
  max_results: z.number().int().min(1).max(10).default(5).describe('最多返回的结果数量，1-10，默认为 5'),
  use_cache: z.boolean().default(true).optional().describe('是否允许用本地缓存的旧结果；要拿最新消息传 false'),
});

export type SearchToolArgs = z.infer<typeof searchToolParameters>;

export interface SearchToolOptions {
  readonly provider: SearchProvider; // 依赖注入：具体后端由此塞入
  readonly cache?: ResponseCache;    // 检索结果缓存（省额度）；未开启则不传
}

export class SearchTool implements Tool {
  readonly name = 'web-search';
  readonly description = '在互联网上搜索相关信息，返回标题、链接和摘要。适用于查找最新资讯、官方文档、技术问题等。';
  // 将运行时类型校验器，变成发给模型的参数说明书
  readonly parameters: JSONSchema = zodSchemaToToolParameters(searchToolParameters);

  private readonly provider: SearchProvider;
  private readonly cache: ResponseCache | undefined;
  constructor(options: SearchToolOptions) {
    this.provider = options.provider;
    this.cache = options.cache;
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    // ① 参数校验。
    const parsed = searchToolParameters.safeParse(args);
    if (!parsed.success) {return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };}

    const { query, max_results, use_cache = true } = parsed.data;

    // ② 缓存命中：同查询词同条数直接复用，不再烧 Tavily 额度。
    const cacheKey = this.cache !== undefined && use_cache
      ? ResponseCache.key('web-search', [query.trim().toLowerCase(), String(max_results)])
      : undefined;
    if (this.cache !== undefined && cacheKey !== undefined) {
      const hit = await this.cache.get(cacheKey);
      if (hit !== undefined) {return { ok: true, data: `[本地缓存命中]\n${hit}` };}
    }

    try {
      // ③ 委托：把参数传给后端（无外部信号就不带 signal，让 provider 用自身超时）。
      const result = await this.provider.search(query, {
        maxResults: max_results,
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
      });
      // ④ 排版成文本后返回成功，并写入缓存。
      const formatted = formatResults(result);
      if (this.cache !== undefined && cacheKey !== undefined) {
        await this.cache.set(cacheKey, `search: ${query}`, formatted);
      }
      return { ok: true, data: formatted };
    } catch (error: unknown) {
      // 超时/中止单独标注；其它失败带原因返回。
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return { ok: false, error: 'Error: search timed out' };
      }
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Error: ${reason}` };
    }
  }
}

/** 把规范化结果排版成模型可读的多行文本。 */
function formatResults(result: SearchProviderResult): string {
  const lines: string[] = [`搜索结果: "${result.query}"`, '---'];

  for (const item of result.results) {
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
