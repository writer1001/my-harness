/**
 * serper-provider.ts —— Google 检索的付费/免费额度后端（需 Key）
 *
 * 为什么要有它：Tavily 是当前的唯一检索后端，额度耗尽或被限流时 web-search 会整轮失败，
 * 而限时评测里没有"下一次机会"。Serper 走 JSON 接口、返回结构稳定，且是同一类查询的
 * 独立供应商——真正值钱的是"故障域不同"，不是"搜索结果更好"。
 *
 * 缺 Key 在构造期就拒：这是配置错误，不该拖到对话中途才炸（同 tavily-provider）。
 */
import type {
  SearchProvider,
  SearchProviderOptions,
  SearchProviderResult,
  SearchResultItem,
} from './search-provider.js';
import { MAX_API_BODY, MAX_ERROR_DETAIL, readCappedText } from '../../support/safe-body.js';

const SERPER_ENDPOINT = 'https://google.serper.dev/search';

/** 单次检索的缺省超时（毫秒）；链式调用另有更紧的上限。 */
const DEFAULT_TIMEOUT_MS = 20_000;

interface SerperOrganic {
  title?: string;
  link?: string;
  snippet?: string;
  date?: string | number;
  position?: number;
}

interface SerperResponse {
  organic?: SerperOrganic[];
  answerBox?: { answer?: string; snippet?: string };
  knowledgeGraph?: { description?: string };
}

export interface SerperSearchProviderOptions {
  readonly apiKey: string;      // 必须非空
  /** 单次检索的超时；缺省取构造函数的默认值，链式调用另有更紧的上限。 */
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export class SerperSearchProvider implements SearchProvider {
  readonly name = 'serper';

  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly doFetch: typeof fetch;

  constructor(options: SerperSearchProviderOptions) {
    if (options.apiKey.trim() === '') {
      throw new Error('配置错误：未提供 search.serperKey（Serper 免费额度见 serper.dev）');
    }
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.doFetch = options.fetchImpl ?? fetch;
  }

  async search(query: string, options: SearchProviderOptions): Promise<SearchProviderResult> {
    const signal = options.signal ?? AbortSignal.timeout(this.timeoutMs);
    const response = await this.doFetch(SERPER_ENDPOINT, {
      method: 'POST',
      // Key 走请求头：不进 URL 就不会被日志、轨迹或错误文案顺带念出去。
      headers: { 'Content-Type': 'application/json', 'X-API-KEY': this.apiKey },
      body: JSON.stringify({ q: query, num: Math.min(10, Math.max(1, options.maxResults)) }),
      signal,
    });

    if (!response.ok) {
      const detail = await readCappedText(response, MAX_ERROR_DETAIL);
      // 只带状态与短正文，绝不回显请求头：出错时把 Key 写进日志等于把它交进轨迹。
      throw new Error(`Serper API Error: HTTP ${response.status} ${response.statusText} ${detail.ok ? detail.text.slice(0, 200) : ''}`.trim());
    }

    const raw = await readCappedText(response, MAX_API_BODY);
    if (!raw.ok) {throw new Error(`Serper API Error: ${raw.error}`);}
    const data = JSON.parse(raw.text) as SerperResponse;

    const results = (data.organic ?? [])
      .filter((item): item is SerperOrganic & { link: string } => typeof item.link === 'string' && item.link !== '')
      .slice(0, options.maxResults)
      .map((item): SearchResultItem => {
        const date = typeof item.date === 'string' || typeof item.date === 'number' ? String(item.date) : undefined;
        return {
          title: item.title ?? item.link,
          url: item.link,
          snippet: item.snippet ?? '',
          ...(date !== undefined ? { publishedDate: date } : {}),
        };
      });

    // 三家字段里挑第一个可用的整段答案；都没有就不给（宁可让模型自己从条目里判）。
    const answer = data.answerBox?.answer ?? data.answerBox?.snippet ?? data.knowledgeGraph?.description;

    return {
      query,
      results,
      ...(typeof answer === 'string' && answer.trim() !== '' ? { answer } : {}),
    };
  }
}
