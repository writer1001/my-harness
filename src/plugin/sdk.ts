/**
 * sdk.ts —— 外部插件可用的 API 面
 *
 * 这个文件是插件与核心之间**唯一的合法接触点**：插件只从这里取类型与辅助函数，不深路径
 * 引用 `src/` 内部模块。理由不是洁癖——内部模块随时会重构，插件却不会跟着改；一旦让外部
 * 代码依赖 `implementations/tools/support/safe-fetch.js` 这类路径，某次内部搬迁就会让插件
 * 静默装载失败，而报错现场离根因极远。有了单一入口，将来要收窄或换路径只改这一处。
 *
 * 信任模型写在前头：外部插件是**同权限代码**，它能读项目文件、发任意请求、起子进程，
 * 框架不拦也不沙箱（自用工具的既定取向）。所以启用与否由用户在配置里显式决定。
 *
 * 服务面如何到达工具：登记簿的工厂函数本来就接收挂载上下文，所以插件声明的是
 * "从服务面造工具"的工厂，而不是工具实例本身。这样没有全局可变量，也没有挂载时序耦合——
 * 同一份插件被两个不同服务的登记簿装载，各自拿到自己的服务。
 */
import type { z, ZodType } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../types/index.js';
import type { Disposer } from '../preset/registry.js';
import { zodSchemaToToolParameters } from '../utils/zod-to-schema.js';
import { parseToolArgs, type ParsedArgs } from '../implementations/tools/support/tool-args.js';

/** 插件挂载时拿到的服务面。只有取回能力：其余内部设施一律不暴露。 */
export interface PluginServices {
  /**
   * 带 SSRF 逐跳校验、协议白名单、体积闸门的取回。与内置抓取工具同一套策略——
   * 不给裸 fetch，是为了让"插件能不能打内网"这个问题在核心一处有答案，而不是每个插件自定。
   * 非 2xx 不报错而是交回状态码：让插件自己判断这算不算业务失败（风控页常是 200 + HTML）。
   */
  fetchText(url: string, options?: PluginFetchOptions): Promise<PluginFetchResult>;
}

export interface PluginFetchOptions {
  readonly headers?: Record<string, string>;
  readonly referer?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type PluginFetchResult =
  | { readonly ok: true; readonly status: number; readonly body: string; readonly finalUrl: string; readonly contentType: string }
  | { readonly ok: false; readonly error: string };

/** 登记簿工厂收到的上下文：服务面住在上面，装载层负责填。 */
export interface PluginContext {
  readonly services: PluginServices;
}

/** 插件声明的一个工具：名字注册期就要（登记簿按它建索引），实例延迟到解析时用服务面造。 */
export interface PluginToolSpec {
  readonly name: string;
  create(services: PluginServices): Tool;
}

/**
 * 插件挂载只需 register。声明成最小接口而不是直接用 ToolRegistry：登记簿的泛型
 * 上下文会参与结构比较（私有字段也在内），那会把"插件能用任何带 services 的上下文"
 * 这条本来成立的事实，卡在类型不变性上。
 */
export interface PluginRegistry {
  register(name: string, factory: (context: PluginContext) => Tool): Disposer;
}

/** 插件的对外形状：与内置 ToolPlugin 同一个契约，装载器按它做运行时校验。 */
export interface ExternalPlugin {
  readonly name: string;
  mount(registry: PluginRegistry): Disposer;
}

/**
 * 声明一个外部插件：给出名字与它提供的工具清单。
 * 写成函数而不是让插件手搓 mount 循环，有两个收益：注册/注销的对称性由这里统一保证
 * （漏掉一个 disposer 是插件作者最容易犯的错），也让装载器的形状校验有稳定的靶子。
 */
export function definePlugin(name: string, tools: readonly PluginToolSpec[]): ExternalPlugin {
  return {
    name,
    mount(registry: PluginRegistry): Disposer {
      const disposers: Disposer[] = [];
      for (const spec of tools) {
        disposers.push(registry.register(spec.name, (context) => spec.create(context.services)));
      }
      return () => {for (const dispose of disposers) {dispose();}};
    },
  };
}

/**
 * 工具参数的对外声明由 zod 派生，与内置工具同一条纪律：模型看到的形状和回来校验的形状
 * 不可能脱节。派生发生在构造期，所以每次调用不重复付转换代价。
 */
export interface ToolSpec<TSchema extends ZodType> {
  readonly name: string;
  readonly description: string;
  readonly parameters: TSchema;
  readonly timeoutMs?: number;
  execute(args: unknown, context: ToolContext, services: PluginServices): Promise<ToolResult>;
}

/**
 * 造一个"从服务面出生"的工具工厂，直接可用作 PluginToolSpec.create。
 *
 * 参数校验的插件侧入口也在这里统一（复用核心的 parseToolArgs），于是"未知键显式拒绝"
 * 这类护栏对插件同样成立——否则模型对内置工具与插件工具会撞上两种失败行为。
 */
export function defineTool<TSchema extends ZodType>(spec: ToolSpec<TSchema>): (services: PluginServices) => Tool {
  const parameters = zodSchemaToToolParameters(spec.parameters) as JSONSchema;
  return (services) => ({
    name: spec.name,
    description: spec.description,
    parameters,
    ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    execute: (args, context) => spec.execute(args, context, services),
  });
}

/** 参数自校验：失败返回的结构与 ToolResult 失败分支同形，可直接 `return parsed`。 */
export function parseArgs<S extends ZodType>(schema: S, args: unknown): ParsedArgs<z.infer<S>> {
  return parseToolArgs(schema, args);
}
