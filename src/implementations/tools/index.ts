/**
 * tools 模块的对外出口。
 *
 * 约定：barrel 只导出工具类与模型契约配套类型（Args/Options/Parameters）。
 * 横切护栏与内部设施（safe-fetch / robots / path-safety / output-layout /
 * manifest / read-cap）不经 barrel——它们是实现细节，消费方（工具内部与
 * 测试）一律深路径引用，避免内部函数被误当公共 API。
 */

export { FetchTool, fetchParameters } from './web/fetch-tool.js';
export type { FetchToolArgs, FetchToolOptions } from './web/fetch-tool.js';

export { RenderTool, renderParameters } from './web/render-tool.js';
export type { RenderToolArgs, RenderToolOptions } from './web/render-tool.js';

export { CrawlTool, crawlParameters } from './web/crawl-tool.js';
export type { CrawlToolArgs, CrawlToolOptions } from './web/crawl-tool.js';

export { SiteCrawlTool, siteCrawlParameters } from './web/site-crawl-tool.js';
export type { SiteCrawlToolArgs, SiteCrawlToolOptions } from './web/site-crawl-tool.js';

export { FileDownloadTool, fileDownloadParameters } from './download/file-download-tool.js';
export type { FileDownloadToolArgs, FileDownloadToolOptions } from './download/file-download-tool.js';

export { MediaDownloadTool, mediaDownloadParameters } from './download/media-download-tool.js';
export type { MediaDownloadToolArgs, MediaDownloadToolOptions, YtDlpRunner, YtDlpRunResult } from './download/media-download-tool.js';

export { BulkFetchTool, bulkFetchParameters } from './download/bulk-fetch-tool.js';
export type { BulkFetchToolArgs, BulkFetchToolOptions } from './download/bulk-fetch-tool.js';

export { DocumentReadTool, documentReadParameters } from './fs/document-read-tool.js';
export type { DocumentReadToolArgs, DocumentReadToolOptions } from './fs/document-read-tool.js';

export { FileInfoTool, fileInfoParameters } from './fs/file-info-tool.js';
export type { FileInfoArgs, FileInfoToolOptions } from './fs/file-info-tool.js';

export { FileWriteTool, fileWriteParameters } from './fs/file-write-tool.js';
export type { FileWriteToolArgs, FileWriteToolOptions } from './fs/file-write-tool.js';

export { FileReadTool, fileReadParameters } from './fs/file-read-tool.js';
export type { FileReadToolArgs, FileReadToolOptions } from './fs/file-read-tool.js';

export { ImageViewTool, imageViewParameters, DEFAULT_IMAGE_MAX_BYTES, HARD_IMAGE_MAX_BYTES } from './fs/image-view-tool.js';
export type { ImageViewArgs, ImageViewToolOptions } from './fs/image-view-tool.js';

export { InputReadTool, inputReadParameters } from './fs/input-read-tool.js';
export type { InputReadToolArgs, InputReadToolOptions } from './fs/input-read-tool.js';

export { ListDirTool, listDirParameters } from './fs/list-dir-tool.js';
export type { ListDirToolArgs, ListDirToolOptions } from './fs/list-dir-tool.js';

export { LocalCommandExecutor, ShellTool, shellParameters } from './agent/shell/index.js';
export type { ShellToolArgs, ShellToolOptions } from './agent/shell/index.js';

export { SearchFileTool, searchFileParameters } from './fs/search-file-tool.js';
export type { SearchFileArgs, SearchFileOptions } from './fs/search-file-tool.js';

export { SearchContentTool, searchContentParameters } from './fs/search-content-tool.js';
export type { SearchContentArgs, SearchContentToolOptions } from './fs/search-content-tool.js';

export { FileEditTool, fileEditParameters } from './fs/file-edit-tool.js';
export type { FileEditArgs, FileEditToolOptions } from './fs/file-edit-tool.js';

export { MemoryWriteTool, memoryWriteParameters } from './memory/memory-write-tool.js';
export type { MemoryWriteArgs, MemoryWriteToolOptions } from './memory/memory-write-tool.js';

export { TodoWriteTool, todoWriteParameters } from './agent/todo-write-tool.js';
export type { TodoWriteArgs } from './agent/todo-write-tool.js';

export { TaskTool, taskParameters } from './agent/task-tool.js';
export type { TaskToolArgs, TaskToolOptions, SubagentRequest, SubagentOutcome, SubagentSpawner } from './agent/task-tool.js';

export { BilibiliTool, bilibiliParameters } from './sites/bilibili-tool.js';
export type { BilibiliArgs, BilibiliToolOptions } from './sites/bilibili-tool.js';

export { PlatformExtractTool, platformExtractParameters } from './sites/platform-tool.js';
export type { PlatformExtractArgs, PlatformExtractToolOptions } from './sites/platform-tool.js';

export {
  createSearchProvider,
  DEFAULT_SEARCH_ORDER,
  DuckDuckgoSearchProvider,
  FallbackSearchProvider,
  SearchTool,
  SEARCH_BACKENDS,
  searchParameters,
  SerperSearchProvider,
  TavilySearchProvider,
} from './web/search/index.js';
export type {
  FallbackSearchProviderOptions,
  SearchBackend,
  SearchBackendName,
  SearchProvider,
  SearchProviderConfig,
  SearchProviderOptions,
  SearchProviderResult,
  SearchResultItem,
  SearchToolArgs,
  SearchToolOptions,
} from './web/search/index.js';
