/**
 * search 子模块的对外出口。
 *
 * 约定：SearchTool 与两个 provider 由此统一导出；tools/index.ts 继续向上转发。
 */

export { SearchTool, searchToolParameters } from './search-tool.js';
export type { SearchToolArgs, SearchToolOptions } from './search-tool.js';

export { DuckDuckGoSearchProvider } from './duckduckgo-provider.js';
export type { DuckDuckGoSearchProviderOptions } from './duckduckgo-provider.js';

export { TavilySearchProvider } from './tavily-provider.js';
export type { TavilySearchProviderOptions } from './tavily-provider.js';

export { createSearchProvider } from './factory.js';
export type { SearchApiKey, SearchProviderConfig } from './factory.js';

export type {
  SearchProvider,
  SearchProviderName,
  SearchProviderOptions,
  SearchProviderResult,
  SearchResultItem,
} from './search-provider.js';
