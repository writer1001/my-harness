/**
 * plugin 模块的对外出口：外部插件的加载通路与插件 API 面。
 *
 * 与 preset 的分工：preset 管"名字→实例"与角色装载，本模块管"目录→插件对象"。
 * 外部插件一旦被装载，与内置插件在登记簿里没有任何区别。
 */
export { loadExternalPlugins } from './load.js';
export type { LoadPluginsOptions, LoadedPlugins } from './load.js';

export { createPluginServices } from './services.js';

export { definePlugin, defineTool, parseArgs } from './sdk.js';
export type {
  ExternalPlugin, PluginContext, PluginFetchOptions, PluginFetchResult,
  PluginRegistry, PluginServices, PluginToolSpec, ToolSpec,
} from './sdk.js';
