/**
 * tavily-provider.ts —— 需 Key 的检索后端（免费额度）
 *
 * 走 Tavily REST API（POST + Bearer）。核心点：缺 Key 在"构造期"就抛错，
 * 让配置错误在装配阶段失败，而不是进对话中途才炸。
 */
import type {
  SearchProvider,
  SearchProviderOptions,
  SearchProviderResult,
  SearchResultItem,
} from './search-provider.js';

interface TavilyApiResult {
  title: string;
  url: string;
  content: string;
  published_date?: string | null;
}
interface TavilyApiResponse {
  results: TavilyApiResult[];
  answer?: string | null;
}

export interface TavilySearchProviderOptions {
  readonly apiKey: string;      // 必须非空
  readonly timeoutMs?: number;  // 默认 20 秒
  readonly fetchImpl?: typeof fetch;
}

export class TavilySearchProvider implements SearchProvider {
  readonly name = 'tavily';

  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly doFetch: typeof fetch;

  constructor(options: TavilySearchProviderOptions) {
    // 缺 Key 立即失败（fail-loud），不留到场次运行。
    if (options.apiKey.trim() === '') {
      throw new Error(
        '配置错误：选择 tavily 检索后端但未提供 Key（配置项 search.tavilyApiKey 或环境变量 TAVILY_API_KEY）',
      );
    }
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.doFetch = options.fetchImpl ?? fetch;
  }

  async search(query: string, options: SearchProviderOptions): Promise<SearchProviderResult> {
    const signal = options.signal ?? AbortSignal.timeout(this.timeoutMs);

    const body = JSON.stringify({
      query,
      max_results: options.maxResults,
      include_answer: false,        // 不请求整段 AI 摘要，控 token
      include_raw_content: false,   // 不返回全文，控 token
    });

    const response = await this.doFetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body,
      signal,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Search API Error: HTTP ${response.status} ${response.statusText} ${detail}`);
    }

    const data = (await response.json()) as TavilyApiResponse;

    // answer / published_date 均可能为 null，归一化为 undefined 再放入，避免下游把 null 当 string 用。
    const answer = data.answer ?? undefined;

    // 把 Tavily 结果映射成规范化 SearchResultItem（published_date → publishedDate）。
    return {
      query,
      results: data.results.map((item): SearchResultItem => {
        const publishedDate = item.published_date ?? undefined;
        return {
          title: item.title,
          url: item.url,
          snippet: item.content,
          ...(publishedDate !== undefined ? { publishedDate } : {}),
        };
      }),
      ...(answer !== undefined ? { answer } : {}),
    };
  }
}
