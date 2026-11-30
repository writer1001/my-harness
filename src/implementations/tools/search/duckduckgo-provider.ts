/**
 * duckduckgo-provider.ts —— 免费无 Key 的检索后端
 *
 * 原理：DuckDuckGo 没有公开 JSON API，本实现抓其 HTML 端点并用正则提取。
 * 因此它是"尽力而为"的启发式——上游改版就要调整正则。
 * 特殊点：结果链接是 DDG 的重定向（uddg=真实URL），需解码还原真实地址。
 */
import { cleanHtml } from '../../../utils/html-cleaner.js';
import type {
  SearchProvider,
  SearchProviderOptions,
  SearchProviderResult,
  SearchResultItem,
} from './search-provider.js';

export interface DuckDuckGoSearchProviderOptions {
  readonly timeoutMs?: number;      // 默认 20 秒
  readonly fetchImpl?: typeof fetch; // 测试注入 mock
  readonly endpoint?: string;        // 默认 html 端点，可换代理/镜像
}

/** 浏览器 UA；部分站点据此区别脚本请求。 */
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

export class DuckDuckGoSearchProvider implements SearchProvider {
  readonly name = 'duckduckgo';

  private readonly timeoutMs: number;
  private readonly doFetch: typeof fetch;
  private readonly endpoint: string;

  constructor(options: DuckDuckGoSearchProviderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.doFetch = options.fetchImpl ?? fetch;
    this.endpoint = options.endpoint ?? 'https://html.duckduckgo.com/html/';
  }

  async search(query: string, options: SearchProviderOptions): Promise<SearchProviderResult> {
    // 优先用外部信号，否则按本地超时现建。
    const signal = options.signal ?? AbortSignal.timeout(this.timeoutMs);

    const url = new URL(this.endpoint);
    url.searchParams.set('q', query); // 查询词编码进 q 参数

    const response = await this.doFetch(url, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      signal,
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    const html = await response.text();
    return parseDuckDuckGoHtml(html, query, options.maxResults);
  }
}

/**
 * 从 HTML 抽结果。
 * 目标结构（随上游可能变化）：
 *   标题链接 <a ... class="…result__a…" href="//duckduckgo.com/l/?uddg=<url>">标题</a>
 *   摘要段   <a ... class="…result__snippet…">摘要</a>
 */
function parseDuckDuckGoHtml(html: string, query: string, maxResults: number): SearchProviderResult {
  const titleLinkPattern = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetPattern = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;

  const links: Array<{ title: string; url: string }> = [];

  let match: RegExpExecArray | null;
  // 抓标题链接，够 maxResults 条即停。
  while ((match = titleLinkPattern.exec(html)) !== null && links.length < maxResults) {
    const href = match[1];   // 捕获组按下标访问得 string | undefined，先判空
    const rawTitle = match[2];
    if (href === undefined || rawTitle === undefined) {
      continue;
    }
    const title = cleanHtml(rawTitle);
    const url = decodeDuckDuckGoRedirect(href);
    if (title === '' || url === '') {
      continue;
    }
    links.push({ title, url });
  }

  // 抓摘要段，与标题按顺序对齐。
  const snippets: string[] = [];
  while ((match = snippetPattern.exec(html)) !== null) {
    const raw = match[1];
    if (raw !== undefined) {
      snippets.push(cleanHtml(raw));
    }
  }

  const results: SearchResultItem[] = [];
  for (let index = 0; index < links.length; index += 1) {
    const link = links[index];
    if (link === undefined) {
      continue;
    }
    results.push({ title: link.title, url: link.url, snippet: snippets[index] ?? '' });
  }

  return { query, results };
}

/**
 * DDG 把真实链接藏在重定向参数 uddg 里；此函数解出真实 URL，失败则原样返回 href。
 */
function decodeDuckDuckGoRedirect(href: string): string {
  try {
    // href 形如 "//duckduckgo.com/l/?uddg=<urlencoded>&rut=…"，是协议相对地址。
    const withScheme = href.startsWith('//') ? `https:${href}` : href;
    const url = new URL(withScheme);
    const uddg = url.searchParams.get('uddg');
    if (uddg !== null && uddg !== '') {
      return decodeURIComponent(uddg);
    }
    return href;
  } catch {
    return href;
  }
}
