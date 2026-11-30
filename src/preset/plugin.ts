import type { Disposer, ToolRegistry } from './registry.js';
/**
 * plugin.ts —— 工具插件的契约/接口
 *
 * 作用：定义"插件"长什么样。一个插件 = 一组相关能力（如 web 插件带
 * fetch + search），它负责把自己贡献的工具注册进登记簿。
 *
 * mount 是副作用入口（往登记簿 register），并返回聚合注销器。
 * 这样"挂载插件"与"卸载插件"也成对出现，生命周期对称。
 */
export interface ToolPlugin<TCtx> {
  /** 插件名，用于日志与诊断。 */
  readonly name: string;
  /**
   * 把本插件的工具注册进登记簿。
   * @returns 聚合注销器：调用后撤销本插件注册的全部工具。
   */
  mount(registry: ToolRegistry<TCtx>): Disposer;
}
