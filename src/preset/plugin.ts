import type { Disposer, ToolRegistry } from './registry.js';
/**
 * plugin.ts —— 插件契约
 *
 * 一个插件是一组相关能力的打包：声明名字，挂载时把自己那批工具注册进登记簿，
 * 并交回聚合的注销器。挂一次对应拆一次，生命周期对称。外部插件的加载入口也走
 * 这个契约——仓库外的插件由 config.pluginDirs 授权装载（空即不装载），本层只定义契约。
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
