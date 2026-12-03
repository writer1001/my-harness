/**
 * builtin-plugins.ts —— 内置插件
 *
 * 把项目里的工具分组成「插件」挂进登记簿。
 * （web = 抓取+渲染+搜索+整站爬取；files = 读写+直链/媒体下载+素材；code = shell+列目录+搜文件+任务清单）
 */
import type { ResolvedConfig } from '../config/loader.js';
import {
  createSearchProvider,
  FetchTool, RenderTool, SearchTool, TavilyCrawlTool, FileReadTool, FileWriteTool, InputReadTool,
  FileDownloadTool, MediaDownloadTool, ListDirTool, LocalCommandExecutor,
  SearchFileTool, ShellTool, TodoWriteTool,
} from '../implementations/tools/index.js';
import type { ToolPlugin } from './plugin.js';
import type { Disposer, ToolRegistry } from './registry.js';

/** web 插件：网页抓取 + 动态页渲染 + 网页搜索 + 整站爬取（后两者共用 Tavily Key）。 */
const webPlugin: ToolPlugin<ResolvedConfig> = {
  name: 'web',
  mount(registry) {
    const disposers: Disposer[] = [
      registry.register('web-fetch', (config) => new FetchTool({ robotsDefault: config.crawlRobots })),
      registry.register('web-render', (config) => new RenderTool({
        robotsDefault: config.crawlRobots,
        ...(config.crawlCookiesPath !== undefined ? { defaultCookiesFile: config.crawlCookiesPath } : {}),
      })),
      registry.register('web-search', (config) =>
        new SearchTool({ provider: createSearchProvider({ apiKey: config.searchApiKey }) }),
      ),
      registry.register('web-crawl', (config) =>
        new TavilyCrawlTool({ apiKey: config.searchApiKey }),
      ),
    ];
    return () => {for (const dispose of disposers) {dispose();}};
  },
};

/** files 插件：文件写入 / 读取 + 直链/媒体下载 + 用户素材只读。 */
const filesPlugin: ToolPlugin<ResolvedConfig> = {
  name: 'files',
  mount(registry) {
    const disposers: Disposer[] = [
      registry.register('file-write', () => new FileWriteTool()),
      registry.register('file-read', () => new FileReadTool()),
      registry.register('file-download', () => new FileDownloadTool()),
      registry.register('media-download', () => new MediaDownloadTool()),
      registry.register('input-read', () => new InputReadTool()),
    ];
    return () => {for (const dispose of disposers) {dispose();}};
  },
};

/** code 插件：shell 执行、目录/文件定位、任务清单（写代码/跑项目场景）。 */
const codePlugin: ToolPlugin<ResolvedConfig> = {
  name: 'code',
  mount(registry) {
    const disposers: Disposer[] = [
      registry.register('shell', () => new ShellTool({ executor: new LocalCommandExecutor() })),
      registry.register('list-dir', () => new ListDirTool()),
      registry.register('search-file', () => new SearchFileTool()),
      registry.register('todo-write', () => new TodoWriteTool()),
    ];
    return () => {for (const dispose of disposers) {dispose();}};
  },
};


/** 全部内置插件的清单。 */
export const builtinPlugins: readonly ToolPlugin<ResolvedConfig>[] = [webPlugin, filesPlugin, codePlugin];

/**
 * 把全部内置插件挂进登记簿，返回总注销器。
 */
export function mountBuiltinPlugins(registry: ToolRegistry<ResolvedConfig>): Disposer {
  const disposers = builtinPlugins.map((plugin) => plugin.mount(registry));
  return () => {for (const dispose of disposers) {dispose();}};
}
