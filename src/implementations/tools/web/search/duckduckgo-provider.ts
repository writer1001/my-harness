/**
 * duckduckgo-provider.ts —— 免 Key 的最后一条检索退路
 *
 * 存在理由只有一个：前两家（需 Key）都不可用时，检索工具不该直接判死——一次 HTTP 失败
 * 就让整题答不出来，代价远高于多试一条免凭据通道。
 *
 * 三条必须做对的事：
 * 1. **它不是 API**：html.duckduckgo.com 是给人看的无 JS 页，会被限流、会返回人机校验页。
 *    所以命中异常页要如实报错（而不是交回 0 条让模型以为"搜不到"），且它是链尾不是链首。
 * 2. **链接是 `/l/?uddg=` 跳转**：不还原就等于把 DDG 的中转页交给模型，web-fetch 再抓会拿到
 *    重定向壳；解码后还要只认 http(s)，否则 `javascript:` 之类会随结果进窗口。
 * 3. 固定公开端点，逐跳地址校验不适用（同 Tavily/Serper），但响应体照过体积闸门。
 */
import { load } from 'cheerio';
import type {
  SearchProvider,
  SearchProviderOptions,
  SearchProviderResult,
  SearchResultItem,
} from './search-provider.js';
import { MAX_TEXT_BODY, readCappedText } from '../../support/safe-body.js';

const DDG_ENDPOINT = 'https://html.duckduckgo.com/html/';
/** 无 JS 端点是给人用的：UA 太"脚本"会被直接挡，这里用一个普通浏览器串。 */
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** 单次检索的缺省超时（毫秒）：链尾兜底通道不该被限流端点拖死等。 */
const DEFAULT_TIMEOUT_MS = 20_000;

export interface DuckDuckgoSearchProviderOptions {
  /** 单次检索的超时；缺省取构造函数的默认值，链式调用另有更紧的上限。 */
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export class DuckDuckgoSearchProvider implements SearchProvider {
  readonly name = 'duckduckgo';

  private readonly timeoutMs: number;
  private readonly doFetch: typeof fetch;

  constructor(options: DuckDuckgoSearchProviderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.doFetch = options.fetchImpl ?? fetch;
  }

  async search(query: string, options: SearchProviderOptions): Promise<SearchProviderResult> {
    const signal = options.signal ?? AbortSignal.timeout(this.timeoutMs);
    const url = `${DDG_ENDPOINT}?q=${encodeURIComponent(query)}`;
    const response = await this.doFetch(url, {
      method: 'GET',
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
      signal,
    });

    if (!response.ok) {
      throw new Error(`DuckDuckGo HTTP ${response.status} ${response.statusText}`);
    }
    const body = await readCappedText(response, MAX_TEXT_BODY);
    if (!body.ok) {throw new Error(`DuckDuckGo 响应过大：${body.error}`);}

    // 0 条有两种含义："确实没有结果"与"被限流/要人机验证"。两者对模型的指引相反，必须分开。
    const items = parseResults(body.text, options.maxResults);
    if (items.length === 0 && looksBlocked(body.text)) {
      throw new Error('DuckDuckGo 返回校验页或空壳（可能被限流），未取得结果');
    }
    return { query, results: items };
  }
}

/** 取自然结果：标题+链接必有色，摘要与日期可选；广告位与 DDG 自家页一律丢。 */
function parseResults(html: string, limit: number): SearchResultItem[] {
  const $ = load(html);
  const out: SearchResultItem[] = [];
  for (const element of $('.result').toArray()) {
    if (out.length >= limit) {break;}
    const node = $(element);
    if (node.hasClass('result--ad')) {continue;}
    const anchor = node.find('a.result__a').first();
    const target = resolveTarget(anchor.attr('href') ?? '');
    if (target === undefined) {continue;}
    const snippet = node.find('.result__snippet').first().text().replace(/\s+/g, ' ').trim();
    const date = node.find('.result__date').first().text().trim();
    out.push({
      title: anchor.text().replace(/\s+/g, ' ').trim() || target,
      url: target,
      snippet,
      ...(date !== '' ? { publishedDate: date } : {}),
    });
  }
  return out;
}

/**
 * `/l/?uddg=<encoded>` → 真实地址；直链原样保留。
 * 只放行 http(s)：DDG 的中转参数可被写成任意 scheme，放过去等于把可执行链接交给下游工具。
 */
function resolveTarget(href: string): string | undefined {
  if (href === '') {return undefined;}
  let absolute: URL;
  try {
    absolute = new URL(href, DDG_ENDPOINT);
  } catch {return undefined;}
  const redirect = absolute.searchParams.get('uddg');
  const candidate = redirect !== null && redirect !== '' ? redirect : absolute.toString();
  let target: URL;
  try {
    target = new URL(candidate);
  } catch {return undefined;}
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {return undefined;}
  if (target.hostname.endsWith('duckduckgo.com')) {return undefined;} // 自家设置页/反馈页不是来源
  return target.toString();
}

/** 被挡的形态：校验页、异常页，或整页没有一个结果节点。 */
function looksBlocked(html: string): boolean {
  const lowered = html.toLowerCase();
  return lowered.includes('anomaly') || lowered.includes('challenge')
    || lowered.includes('unusual traffic') || !lowered.includes('result__a');
}
