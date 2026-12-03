/**
 * tools 模块的对外出口。
 *
 * 约定：AgentLoop 只通过 {@link Tool} 接口消费工具；新增能力在此导出即可。
 */

export { FetchTool, fetchToolParameters } from './fetch-tool.js';
export type { FetchToolArgs, FetchToolOptions } from './fetch-tool.js';

export { RenderTool, renderToolParameters } from './render-tool.js';
export type { RenderToolArgs, RenderToolOptions } from './render-tool.js';

export { TavilyCrawlTool, crawlToolParameters } from './crawl-tool.js';
export type { TavilyCrawlToolArgs, TavilyCrawlToolOptions } from './crawl-tool.js';

export { FileDownloadTool, fileDownloadToolParameters } from './file-download-tool.js';
export type { FileDownloadToolArgs, FileDownloadToolOptions } from './file-download-tool.js';

export { MediaDownloadTool, mediaDownloadParameters } from './media-download-tool.js';
export type { MediaDownloadToolArgs, MediaDownloadToolOptions, YtDlpRunner, YtDlpRunResult } from './media-download-tool.js';

export { FileInfoTool, fileInfoParameters } from './file-info-tool.js';
export type { FileInfoArgs, FileInfoToolOptions } from './file-info-tool.js';

export { classifyKind, planOutputPath, planMediaDir, sanitizeJob, kindDir, JOB_ROOT, type OutputKind } from './output-layout.js';
export { appendManifest, findExistingDownload, readManifest, MANIFEST_REL_PATH, type ManifestEntry } from './manifest.js';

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
  SearchTool,
  searchToolParameters,
  TavilySearchProvider,
} from './search/index.js';
export type {
  SearchProvider,
  SearchProviderConfig,
  SearchProviderOptions,
  SearchProviderResult,
  SearchResultItem,
  SearchToolArgs,
  SearchToolOptions,
} from './search/index.js';
