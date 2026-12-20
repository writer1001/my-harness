/**
 * preset 模块：把角色文件变成可运行的工具集。
 *
 * 三层职责各自独立：登记簿管"名字→实例"（带对称注销），插件管"一组能力一起挂/拆"，
 * 装载器管"角色文件的校验与解析"。外部插件的加载入口同样走 ToolPlugin 契约，刻意未实现。
 */

export { ToolRegistry } from './registry.js';
export type { Disposer, ToolFactory } from './registry.js';

export type { ToolPlugin } from './plugin.js';

export { builtinPlugins, mountBuiltinPlugins } from './builtin-plugins.js';
export type { MountContext } from './builtin-plugins.js';

export { DEFAULT_PRESET_DIR, loadPreset } from './load.js';
export type { LoadedPreset, LoadPresetOptions } from './load.js';

export { presetConfigSchema } from './schema.js';
export type { PresetConfig } from './schema.js';
