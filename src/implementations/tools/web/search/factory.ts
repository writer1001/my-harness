/**
 * factory.ts —— 检索后端装配：把配置里的选型信息变成具体后端实例
 *
 * 选型集中在这一步，不散落在工具或别处。多家时套一条 FallbackSearchProvider（按优先级轮询），
 * 只有一家可用时直接交那一家——不给单后端套无谓的壳，`provider.name` 因此要么是这家本身，
 * 要么是 `a→b` 这样的实际链路。
 *
 * 顺序与取凭据都在这里定，工具层与模型层都不感知：**模型看到的 web-search 契约一字不改**，
 * 换后端、加兜底都是配置与装配的事。
 */
import { TavilySearchProvider } from './tavily-provider.js';
import { SerperSearchProvider } from './serper-provider.js';
import { DuckDuckgoSearchProvider } from './duckduckgo-provider.js';
import { FallbackSearchProvider, type SearchBackend } from './fallback-provider.js';
import type { SearchBackendName } from '../../../../types/index.js';
import type { SearchProvider } from './search-provider.js';

/** 可选项清单（配置层的取值范围由 schema 用同样三个字把住）。 */
export const SEARCH_BACKENDS = ['serper', 'tavily', 'duckduckgo'] as const;
export type { SearchBackendName };

/** 缺省优先级：Serper（Google 结果质量）→ Tavily → DuckDuckGo（免 Key 的最后退路）。 */
export const DEFAULT_SEARCH_ORDER: readonly SearchBackendName[] = SEARCH_BACKENDS;

/** 单家尝试的时间帽：链式调用里取 min(本值, 剩余预算)，避免兜底把整题预算吃掉。 */
const BACKEND_MS: Record<SearchBackendName, number> = { serper: 8_000, tavily: 8_000, duckduckgo: 6_000 };

/** 工厂入参：由配置层映射而来，tools 层不感知 ResolvedConfig 的形状。 */
export interface SearchProviderConfig {
  readonly apiKey: string;                              // Tavily（历史必填项）
  readonly serperKey?: string;                          // Serper，省略 = 不启用
  readonly order?: readonly SearchBackendName[];        // 省略 = DEFAULT_SEARCH_ORDER
  readonly onFallback?: (text: string) => void;         // 降级播报（诊断口）
}

export function createSearchProvider(config: SearchProviderConfig): SearchProvider {
  const order = config.order ?? DEFAULT_SEARCH_ORDER;
  const tavilyKey = config.apiKey.trim();
  const serperKey = config.serperKey?.trim() ?? '';

  const built: SearchBackend[] = [];
  for (const name of order) {
    if (name === 'serper') {
      if (serperKey === '') {continue;}
      built.push({ provider: new SerperSearchProvider({ apiKey: serperKey }), timeoutMs: BACKEND_MS.serper });
    } else if (name === 'tavily') {
      if (tavilyKey === '') {continue;}
      built.push({ provider: new TavilySearchProvider({ apiKey: tavilyKey }), timeoutMs: BACKEND_MS.tavily });
    } else {
      built.push({ provider: new DuckDuckgoSearchProvider(), timeoutMs: BACKEND_MS.duckduckgo });
    }
  }
  if (built.length === 0) {
    // 一个后端都建不起来 = 配置错误，死在装配期而不是拖到对话中途（同单后端时代的行为）。
    throw new Error(
      '配置错误：未提供检索 API Key（配置项 search.apiKey；Tavily 免费额度见 tavily.com，'
      + '或填 search.serperKey 走 Serper）',
    );
  }
  const only = built[0];
  if (built.length === 1 && only !== undefined) {return only.provider;}
  return new FallbackSearchProvider({
    backends: built,
    ...(config.onFallback !== undefined ? { onFallback: config.onFallback } : {}),
  });
}
