/**
 * factory.ts —— 检索后端工厂：把配置里的选型信息变成具体后端实例
 *
 * 选型集中在这一步，不散落在工具或别处。目前唯一的后端是需凭据的 Tavily，
 * 凭据是单一必填项——历史上这里曾是多家后端的凭据集合，现已收敛为一条。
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
