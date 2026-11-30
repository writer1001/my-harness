/**
 * preset 模块的对外出口。
 *
 * 约定：消费方（main.ts）从这里导入注册表、插件与 loadPreset，
 * 模块内部文件组织属于实现细节，可自由调整。
 */

export { ToolRegistry } from './registry.js';
export type { Disposer, ToolFactory } from './registry.js';

export type { ToolPlugin } from './plugin.js';

export { builtinPlugins, mountBuiltinPlugins } from './builtin-plugins.js';

export { loadPreset } from './load.js';
export type { LoadedPreset, LoadPresetOptions } from './load.js';

export { presetConfigSchema } from './schema.js';
export type { PresetConfig } from './schema.js';
