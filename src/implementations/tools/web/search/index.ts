/**
 * search 子模块的对外出口。
 *
 * 约定：SearchTool 与 provider 由此统一导出；tools/index.ts 继续向上转发。
 */

export { SearchTool, searchParameters } from './search-tool.js';
export type { SearchToolArgs, SearchToolOptions } from './search-tool.js';

export { TavilySearchProvider } from './tavily-provider.js';
export type { TavilySearchProviderOptions } from './tavily-provider.js';
export { SerperSearchProvider } from './serper-provider.js';
export type { SerperSearchProviderOptions } from './serper-provider.js';
export { DuckDuckgoSearchProvider } from './duckduckgo-provider.js';
export type { DuckDuckgoSearchProviderOptions } from './duckduckgo-provider.js';
export { FallbackSearchProvider } from './fallback-provider.js';
export type { SearchBackend, FallbackSearchProviderOptions } from './fallback-provider.js';

export { createSearchProvider, DEFAULT_SEARCH_ORDER, SEARCH_BACKENDS } from './factory.js';
export type { SearchBackendName, SearchProviderConfig } from './factory.js';

export type {
  SearchProvider,
  SearchProviderOptions,
  SearchProviderResult,
  SearchResultItem,
} from './search-provider.js';
