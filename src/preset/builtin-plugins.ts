/**
 * builtin-plugins.ts —— 内置能力的分组
 *
 * 项目里的工具按能力域分成三组挂进登记簿：web 管页面内容的获取，files 管资源
 * 文件与本地读写，code 管命令执行与项目自查。分组的依据是"哪类任务会想同时用到
 * 它们"，角色文件因此可以按组勾选，不必逐个列长名单。
 */
import type { ResolvedConfig } from '../config/loader.js';
import { ResponseCache } from '../implementations/cache/index.js';
import {
  createSearchProvider,
  FetchTool, RenderTool, SearchTool, CrawlTool, SiteCrawlTool, FileReadTool, FileWriteTool,
  InputReadTool, FileDownloadTool, MediaDownloadTool, FileInfoTool, DocumentReadTool,
  BulkFetchTool, ListDirTool, LocalCommandExecutor, SearchFileTool, ShellTool, TodoWriteTool,
} from '../implementations/tools/index.js';
import type { ToolPlugin } from './plugin.js';
import type { Disposer, ToolRegistry } from './registry.js';

/** web 插件：网页抓取 + 动态页渲染 + 网页搜索 + 整站爬取（后两者共用 Tavily Key）。 */
const webPlugin: ToolPlugin<ResolvedConfig> = {
  name: 'web',
  mount(registry) {
    const disposers: Disposer[] = [
      // 缓存按工厂入参 config 现建（ToolPlugin.mount 只收 registry，不得改签名）；
      // ResponseCache 本身无内存态，多一份实例只是多一层目录读写调度，代价可忽。
      registry.register('web-fetch', (config) => {
        const cache = ResponseCache.fromConfig(config.cache);
        return new FetchTool({
          robotsDefault: config.crawlRobots,
          ...(cache !== undefined ? { cache } : {}),
        });
      }),
      registry.register('web-render', (config) => new RenderTool({
        robotsDefault: config.crawlRobots,
        ...(config.crawlCookiesPath !== undefined ? { defaultCookiesFile: config.crawlCookiesPath } : {}),
      })),
      registry.register('web-search', (config) => {
        const cache = ResponseCache.fromConfig(config.cache);
        return new SearchTool({
          provider: createSearchProvider({ apiKey: config.searchApiKey }),
          ...(cache !== undefined ? { cache } : {}),
        });
      }),
      registry.register('web-crawl', (config) =>
        new CrawlTool({ apiKey: config.searchApiKey }),
      ),
      registry.register('site-crawl', (config) => {
        const cache = ResponseCache.fromConfig(config.cache);
        return new SiteCrawlTool({
          robotsDefault: config.crawlRobots,
          ...(cache !== undefined ? { cache } : {}),
        });
      }),
    ];
    return () => {for (const dispose of disposers) {dispose();}};
  },
};

/** files 插件：文件写入 / 读取 + 产物体检 + 直链/媒体下载 + 用户素材只读。 */
const filesPlugin: ToolPlugin<ResolvedConfig> = {
  name: 'files',
  mount(registry) {
    const disposers: Disposer[] = [
      registry.register('file-write', () => new FileWriteTool()),
      registry.register('file-read', () => new FileReadTool()),
      registry.register('file-download', (config) => new FileDownloadTool({ robotsDefault: config.crawlRobots })),
      registry.register('media-download', () => new MediaDownloadTool()),
      registry.register('file-info', () => new FileInfoTool()),
      registry.register('document-read', () => new DocumentReadTool()),
      registry.register('bulk-fetch', (config) => new BulkFetchTool({ robotsDefault: config.crawlRobots })),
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
