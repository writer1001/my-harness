/**
 * factory.ts —— 检索后端工厂：把「配置」解析成「具体后端实例」
 *
 * 这是显式 resolve 步骤：选型集中于此，不散落在 Tool 或别处。
 * key 的归属查找（按 type）也在此完成——调用方只投喂 provider 与 apiKeys，
 * 不关心各后端凭据差异；凭据集合不以后端名作键，而以「数组 + type」表达。
 */
import { DuckDuckGoSearchProvider } from './duckduckgo-provider.js';
import { TavilySearchProvider } from './tavily-provider.js';
import type { SearchProvider, SearchProviderName } from './search-provider.js';

/** 一条后端凭据：type 归属，apiKey 值。 */
export interface SearchApiKey {
  readonly type: string;
  readonly apiKey: string;
}

/** 工厂入参：由配置层映射而来，tools 层不感知 ResolvedConfig 的形状。 */
export interface SearchProviderConfig {
  readonly provider: SearchProviderName;
  /** 缺省空数组；仅 tavily 后端需要其中一条 */
  readonly apiKeys?: readonly SearchApiKey[];
}

/** 依据配置创建后端：tavily 走 Tavily；否则回退 DuckDuckGo（无 Key 即可用）。 */
export function createSearchProvider(config: SearchProviderConfig): SearchProvider {
  if (config.provider === 'tavily') {
    const key = config.apiKeys?.find((entry) => entry.type === 'tavily')?.apiKey ?? '';
    return new TavilySearchProvider({ apiKey: key }); // 空 key 由构造期 fail-fast
  }
  return new DuckDuckGoSearchProvider();
}
