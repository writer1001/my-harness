/**
 * factory.ts —— 检索后端工厂：把「配置」解析成「具体后端实例」
 *
 * 这是显式 resolve 步骤：选型集中于此，不散落在 Tool 或别处。
 * 后端统一为需 API Key 的 Tavily；apiKey 是单一必填项，不再是多后端凭据集合。
 */
import { TavilySearchProvider } from './tavily-provider.js';
import type { SearchProvider } from './search-provider.js';

/** 工厂入参：由配置层映射而来，tools 层不感知 ResolvedConfig 的形状。 */
export interface SearchProviderConfig {
  readonly apiKey: string;   // config 层已强制必填；空串由构造期兜底 fail-fast
}

export function createSearchProvider(config: SearchProviderConfig): SearchProvider {
  return new TavilySearchProvider({ apiKey: config.apiKey });
}
