/**
 * tools 模块的对外出口。
 *
 * 约定：AgentLoop 只通过 {@link Tool} 接口消费工具；新增能力在此导出即可。
 */

export { FetchTool, fetchToolParameters } from './fetch-tool.js';
export type { FetchToolArgs, FetchToolOptions } from './fetch-tool.js';

export { FileWriteTool, fileWriteToolParameters } from './file-write-tool.js';
export type { FileWriteToolArgs, FileWriteToolOptions } from './file-write-tool.js';

export { FileReadTool, fileReadToolParameters } from './file-read-tool.js';
export type { FileReadToolArgs, FileReadToolOptions } from './file-read-tool.js';

export { InputReadTool, inputReadToolParameters } from './input-read-tool.js';
export type { InputReadToolArgs, InputReadToolOptions } from './input-read-tool.js';

export { ListDirTool, listDirToolParameters } from './list-dir-tool.js';
export type { ListDirToolArgs, ListDirToolOptions } from './list-dir-tool.js';

export { LocalCommandExecutor, ShellTool, shellToolParameters } from './shell/index.js';
export type { ShellToolArgs, ShellToolOptions } from './shell/index.js';

export { SearchFileTool, searchFileParameters } from './search-file-tool.js';
export type { SearchFileArgs, SearchFileOptions } from './search-file-tool.js';

export { TodoWriteTool, todoWriteParameters } from './todo-write-tool.js';
export type { TodoWriteArgs } from './todo-write-tool.js';

export {
  createSearchProvider,
  DuckDuckGoSearchProvider,
  SearchTool,
  searchToolParameters,
  TavilySearchProvider,
} from './search/index.js';
export type {
  SearchProvider,
  SearchProviderConfig,
  SearchProviderName,
  SearchProviderOptions,
  SearchProviderResult,
  SearchResultItem,
  SearchToolArgs,
  SearchToolOptions,
} from './search/index.js';
