/**
 * builtin-plugins.ts —— 内置能力的分组
 *
 * 项目里的工具按能力域分成三组挂进登记簿：web 管页面内容的获取，files 管资源
 * 文件与本地读写，code 管命令执行与项目自查。分组的依据是"哪类任务会想同时用到
 * 它们"，角色文件因此可以按组勾选，不必逐个列长名单。
 */
import { join } from 'node:path';
import type { ResolvedConfig } from '../config/loader.js';
import type { SubagentSpawner } from '../implementations/tools/index.js';
import type { PluginServices } from '../plugin/sdk.js';
import { ResponseCache } from '../implementations/cache/index.js';
import { MemoryStore } from '../implementations/memory/store.js';
import { proxyActiveFromEnv } from '../utils/net-error.js';
import { diag } from '../utils/logger.js';
import { SiteSession } from '../implementations/tools/support/site-session.js';
import {
  createSearchProvider,
  FetchTool, RenderTool, SearchTool, CrawlTool, SiteCrawlTool, FileReadTool, FileWriteTool,
  FileEditTool, SearchContentTool, MemoryWriteTool,
  InputReadTool, FileDownloadTool, MediaDownloadTool, FileInfoTool, DocumentReadTool,
  BulkFetchTool, ListDirTool, LocalCommandExecutor, SearchFileTool, ShellTool, TodoWriteTool,
  TaskTool, BilibiliTool, ImageViewTool, PlatformExtractTool,
} from '../implementations/tools/index.js';
import { SearchRouter } from '../implementations/tools/web/search/search-router.js';
import type { ToolPlugin } from './plugin.js';
import type { Disposer, ToolRegistry } from './registry.js';

/**
 * 挂载上下文：装进登记簿工厂的那份东西。
 *
 * 它是 ResolvedConfig 再加两条装配期才有的能力：子任务委托与服务面。做成扩展型而不是改
 * 全局配置类型，是因为这些字段与配置无关；不注入时（面板测试、子运行时）相关工具就诚实
 * 报错而不是静默可用。
 *
 * services 同时是外部插件的唯一合法入口：它只包含取回能力，因此插件碰不到缓存、
 * 浏览器、文件系统这些内部设施（见 plugin/sdk.ts）。内置与外部插件共用一个登记簿，
 * 所以两者看到的上下文必须是同一个类型。
 */
export interface MountContext extends ResolvedConfig {
  readonly services: PluginServices;
  /**
   * 本次装配的项目根（测试可注入临时目录）。碰文件的工具一律用它而不是自己调
   * projectRoot()：否则测试会静默写进真实仓——真实发生过（memory 写到了仓根）。
   */
  readonly root: string;
  readonly subagent?: SubagentSpawner;
}

/**
 * 本轮是否在走代理：配置项优先，其次看进程环境（用户可能只导了环境变量没写配置）。
 * 取代理时 SSRF 判定只按字面量——本机 DNS 在污染环境下会把境外站返到保留段，
 * 而那条解析结果描述的并不是真会走的路（真连接对象是代理）。
 */
function proxyKnown(config: ResolvedConfig): boolean {
  return config.networkProxy !== undefined || proxyActiveFromEnv();
}

/** web 插件：网页抓取 + 动态页渲染 + 网页搜索 + 整站爬取（后两者共用 Tavily Key）。 */
const webPlugin: ToolPlugin<MountContext> = {
  name: 'web',
  mount(registry) {
    // 同一批工具共担一份站点浏览态：web-fetch 在 m.weibo.cn 建立的游客身份，site-crawl 接着用。
    // 建在 mount 闭包里（工厂入参才拿得到 config），首次用到时按配置现建。
    let session: SiteSession | undefined;
    const sessionFor = (config: ResolvedConfig): SiteSession =>
      session ??= new SiteSession({ enabled: config.crawlSession });
    // 检索路由同理共用一份：web-fetch 抓取成功时要把功劳记给当初给出该 URL 的那家后端，
    // 两边各建一份就成了各记各的账。
    let router: SearchRouter | undefined;
    const routerFor = (): SearchRouter => router ??= new SearchRouter();

    const disposers: Disposer[] = [
      // 缓存按工厂入参 config 现建（ToolPlugin.mount 只收 registry，不得改签名）；
      // ResponseCache 本身无内存态，多一份实例只是多一层目录读写调度，代价可忽。
      registry.register('web-fetch', (config) => {
        const cache = ResponseCache.fromConfig(config.cache);
        return new FetchTool({
          robotsDefault: config.crawlRobots,
          viaProxy: proxyKnown(config),
          session: sessionFor(config),
          router: routerFor(),
          maxCalls: config.webFetchQuota,
          root: config.root,
          ...(config.crawlCookiesPath !== undefined ? { defaultCookiesFile: config.crawlCookiesPath } : {}),
          ...(cache !== undefined ? { cache } : {}),
        });
      }),
      registry.register('web-render', (config) => new RenderTool({
        root: config.root,
        robotsDefault: config.crawlRobots,
        ...(config.crawlCookiesPath !== undefined ? { defaultCookiesFile: config.crawlCookiesPath } : {}),
        ...(config.networkProxy !== undefined ? { proxy: config.networkProxy } : {}),
        viaProxy: proxyKnown(config),
      })),
      registry.register('web-search', (config) => {
        const cache = ResponseCache.fromConfig(config.cache);
        return new SearchTool({
          // 兜底链的降级事实进 stderr：模型只看到结果，人看得到"这次是哪家答的、为什么换"。
          provider: createSearchProvider({
            keys: config.searchKeys,
            order: config.searchOrder,
            router: routerFor(),
            onFallback: (text) => {diag('search', text);},
          }),
          ...(cache !== undefined ? { cache } : {}),
          maxCalls: config.webSearchQuota,
        });
      }),
      registry.register('web-crawl', (config) =>
        new CrawlTool({ apiKey: config.searchKeys.tavily ?? '' }),
      ),
      registry.register('site-crawl', (config) => {
        const cache = ResponseCache.fromConfig(config.cache);
        return new SiteCrawlTool({
          robotsDefault: config.crawlRobots,
          viaProxy: proxyKnown(config),
          session: sessionFor(config),
          ...(cache !== undefined ? { cache } : {}),
        });
      }),
    ];
    return () => {for (const dispose of disposers) {dispose();}};
  },
};

/**
 * files 插件：文件写入 / 读取 / 就地修改 + 内容搜索 + 产物体检 + 直链/媒体下载 + 用户素材只读 + 记忆写入。
 *
 * 本组所有工具一律从 config.root 取根（AGENTS.md 不变量）：碰文件系统的工具自己调
 * projectRoot() 的话，评测/测试注入临时目录后产物会静默写进仓根——真实发生过。
 */
const filesPlugin: ToolPlugin<MountContext> = {
  name: 'files',
  mount(registry) {
    const disposers: Disposer[] = [
      registry.register('file-write', (config) => new FileWriteTool({ root: config.root })),
      registry.register('file-edit', (config) => new FileEditTool({ root: config.root })),
      registry.register('search-content', (config) => new SearchContentTool({ root: config.root })),
      // 记忆工具与装配层的索引注入必须指向同一目录：两边都取 config.root。
      registry.register('memory-write', (config) => new MemoryWriteTool({
        store: new MemoryStore({ root: config.root, dir: config.memoryDir }),
      })),
      registry.register('file-read', (config) => new FileReadTool({ root: config.root })),
      registry.register('image-view', (config) => new ImageViewTool({ root: config.root })),
      registry.register('platform-extract', (config) => new PlatformExtractTool({
        viaProxy: proxyKnown(config),
      })),
      registry.register('file-download', (config) => new FileDownloadTool({
        root: config.root,
        robotsDefault: config.crawlRobots,
        viaProxy: proxyKnown(config),
      })),
      registry.register('media-download', (config) => new MediaDownloadTool({
        root: config.root,
        ...(config.crawlCookiesPath !== undefined ? { cookiesFile: config.crawlCookiesPath } : {}),
        ...(config.networkProxy !== undefined ? { proxy: config.networkProxy } : {}),
        viaProxy: proxyKnown(config),
      })),
      registry.register('file-info', (config) => new FileInfoTool({ root: config.root })),
      registry.register('document-read', (config) => new DocumentReadTool({ root: config.root })),
      registry.register('bulk-fetch', (config) => new BulkFetchTool({
        root: config.root,
        robotsDefault: config.crawlRobots,
        viaProxy: proxyKnown(config),
      })),
      // 用户素材目录跟着根走：临时目录装配时 input/ 也在临时目录里（不存在即如实报空）。
      registry.register('input-read', (config) => new InputReadTool({ inputDir: join(config.root, 'input') })),
    ];
    return () => {for (const dispose of disposers) {dispose();}};
  },
};

/**
 * code 插件：shell 执行、目录/文件定位、任务清单、子代理委托（写代码/跑项目场景）。
 *
 * task 总是登记（登记表形状与角色可用性保持稳定），但只在注入了 spawner 时真能跑：
 * 子运行时的装配不注入，于是最深只有一层子代理（再加工具表筛除，两道护栏）。
 */
const codePlugin: ToolPlugin<MountContext> = {
  name: 'code',
  mount(registry) {
    const disposers: Disposer[] = [
      // shell 的工作目录也锚到 root：评测临时目录里跑的 python/重定向产物必须落在题内。
      registry.register('shell', (config) => new ShellTool({ executor: new LocalCommandExecutor(), defaultCwd: config.root })),
      registry.register('list-dir', (config) => new ListDirTool({ root: config.root })),
      registry.register('search-file', (config) => new SearchFileTool({ root: config.root })),
      registry.register('todo-write', () => new TodoWriteTool()),
      registry.register('task', (config) => new TaskTool({
        ...(config.subagent !== undefined ? { spawner: config.subagent } : {}),
      })),
    ];
    return () => {for (const dispose of disposers) {dispose();}};
  },
};


/**
 * sites 插件：站点适配器。与 web 插件的区别是产出形状——这里给**结构化字段**，
 * 那里给人读的文本。每上一个站就是往这里加一条，核心工具不受波及；外部插件
 * 加载通路打通后，这批会逐步搬到仓外（见架构文档的扩展点）。
 */
const sitesPlugin: ToolPlugin<MountContext> = {
  name: 'sites',
  mount(registry) {
    return registry.register('bilibili', (config) => new BilibiliTool({ viaProxy: proxyKnown(config) }));
  },
};


/** 全部内置插件的清单。 */
export const builtinPlugins: readonly ToolPlugin<MountContext>[] = [webPlugin, filesPlugin, codePlugin, sitesPlugin];

/**
 * 把全部内置插件挂进登记簿，返回总注销器。
 */
export function mountBuiltinPlugins(registry: ToolRegistry<MountContext>): Disposer {
  const disposers = builtinPlugins.map((plugin) => plugin.mount(registry));
  return () => {for (const dispose of disposers) {dispose();}};
}
