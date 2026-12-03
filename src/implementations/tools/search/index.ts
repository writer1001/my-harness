/**
 * search 子模块的对外出口。
 *
 * 约定：SearchTool 与 provider 由此统一导出；tools/index.ts 继续向上转发。
 */

export { SearchTool, searchToolParameters } from './search-tool.js';
export type { SearchToolArgs, SearchToolOptions } from './search-tool.js';

export { TavilySearchProvider } from './tavily-provider.js';
export type { TavilySearchProviderOptions } from './tavily-provider.js';

export { createSearchProvider } from './factory.js';
export type { SearchProviderConfig } from './factory.js';

export type {
  SearchProvider,
  SearchProviderOptions,
  SearchProviderResult,
  SearchResultItem,
} from './search-provider.js';