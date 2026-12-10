/**
 * load.ts —— 外部插件的加载通路
 *
 * 目录约定：`<配置目录>/<插件名>/index.ts|index.js|plugin.ts|plugin.js`，取第一个存在的。
 * 插件名即目录名，必须过标识符白名单——它会被拼进文件路径，不能让用户写的配置把解析引到
 * 项目外或隐藏目录去。
 *
 * 与内置插件走同一个 ToolPlugin 契约，所以登记与注销的对称性、角色文件按名字取工具的机制
 * 全部照旧生效。装载只做三件事：定位入口 → 动态 import 并校验形状 → 交给登记簿挂载。
 *
 * 两条硬规矩：
 * - **动态 import 是边界**，形状必须校验而不是假设插件写得对：模块可能没有默认导出、可能
 *   mount 不是函数。报错要具体到文件路径——装配期用户手上只有一个目录名。
 * - **要么全装上，要么一个都不留**。第二个插件与内置工具重名时，第一个已注册的工具必须退回，
 *   否则登记簿会留下"配置里没启用、却能被调用"的工具，这类半途状态比直接失败难查得多。
 *   回滚用登记簿快照而不是倒序调 disposer：后者在某个 dispose 抛错时会中断，照样留下残局。
 *
 * 信任模型见 sdk.ts 头注释：外部插件是同权限代码，不沙箱。所以启用与否由配置显式决定。
 */
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Disposer, ToolRegistry } from '../preset/registry.js';
import { diag } from '../utils/logger.js';
import type { ExternalPlugin, PluginContext, PluginServices } from './sdk.js';

/** 入口候选，按优先级排列：先约定俗成，再留退路。 */
const ENTRY_NAMES = ['index.ts', 'index.js', 'plugin.ts', 'plugin.js'] as const;
const PLUGIN_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export interface LoadPluginsOptions<TCtx extends PluginContext> {
  /** 相对项目根的目录列表；空数组即完全不装载。 */
  readonly dirs: readonly string[];
  readonly root: string;
  /** 与内置插件共用同一个登记簿，所以重名能当场检出；上下文类型取它的子类即可。 */
  readonly registry: ToolRegistry<TCtx>;
  readonly services: PluginServices;
}

/** 装载结果：注销器 + 已装载插件的名字与入口路径（诊断与面板展示用）。 */
export interface LoadedPlugins {
  readonly dispose: Disposer;
  readonly names: readonly string[];
  readonly entries: readonly string[];
}

/**
 * 装载全部配置到的外部插件。
 * 失败即抛错并回滚已注册的部分——角色文件引用不到工具时，宁可在装配期响亮失败。
 */
export async function loadExternalPlugins<TCtx extends PluginContext>(options: LoadPluginsOptions<TCtx>): Promise<LoadedPlugins> {
  const { dirs, root, registry, services } = options;
  if (dirs.length === 0) {return { dispose: () => {}, names: [], entries: [] };}

  // 上下文只带服务面：登记簿工厂拿到的就是它，插件工具在里面解析自己的取回通路。
  const before = registry.snapshot();
  const disposers: Disposer[] = [];
  const names: string[] = [];
  const entries: string[] = [];
  try {
    for (const rawDir of dirs) {
      const dirRoot = resolveDir(root, rawDir);
      let listed: string[];
      try {
        listed = await readdir(dirRoot);
      } catch {
        // 目录不存在只诊断不致命：个人工具常把插件目录写进 .gitignore，缺目录等于没装插件。
        diag('plugin', `插件目录不存在，跳过：${dirRoot}`);
        continue;
      }
      for (const name of listed.sort()) {
        if (!PLUGIN_NAME.test(name)) {continue;}
        const entry = await findEntry(join(dirRoot, name));
        if (entry === undefined) {
          diag('plugin', `插件目录缺少入口文件，跳过：${join(dirRoot, name)}`);
          continue;
        }
        const plugin = await importPlugin(entry);
        names.push(plugin.name);
        entries.push(entry);
        disposers.push(plugin.mount(registry));
      }
    }
  } catch (error: unknown) {
    registry.restoreSnapshot(before);
    throw error;
  }

  return {
    // 逆序注销：后挂载的插件可能依赖先挂载者注册的名字，拆卸按相反顺序才对称。
    dispose: () => {for (const dispose of [...disposers].reverse()) {dispose();}},
    names,
    entries,
  };
}

/**
 * 配置里的插件目录必须落在项目根内。
 * 越界一律抛错而不是静默跳过：`["/etc"]` 这种写法值得一次明确的拒绝，悄悄什么都不装会让人
 * 以为插件坏了。绝对路径同理——它绕开了"相对项目根"这个约定。
 */
function resolveDir(root: string, raw: string): string {
  const trimmed = raw.trim().replace(/[\\/]$/, '');
  if (trimmed === '' || isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.split(/[\\/]/).includes('..')) {
    throw new Error(`插件目录必须是项目根内的相对路径，得到 "${raw}"`);
  }
  const abs = resolve(root, trimmed);
  if (abs !== root && !abs.startsWith(root + '/')) {
    throw new Error(`插件目录 "${raw}" 解析后越出了项目根：${abs}`);
  }
  return abs;
}

async function findEntry(dir: string): Promise<string | undefined> {
  for (const candidate of ENTRY_NAMES) {
    const path = join(dir, candidate);
    const info = await stat(path).catch(() => undefined);
    if (info !== undefined && info.isFile()) {return path;}
  }
  return undefined;
}

/**
 * 动态 import 并校验形状。
 *
 * 只校验"能不能当插件用"这三件事：有默认导出、name 合法、mount 是函数。不做更深的检查
 * （比如它会注册哪些名字）——重名冲突本来就归登记簿管，它报错比装载器预演更准确。
 */
async function importPlugin(entry: string): Promise<ExternalPlugin> {
  let mod: unknown;
  try {
    mod = await import(pathToFileURL(entry).href);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`插件入口加载失败 ${entry}：${reason}`);
  }
  const candidate = (mod as { default?: unknown }).default;
  if (candidate === null || typeof candidate !== 'object') {
    throw new Error(`插件 ${entry} 没有默认导出（应 export default definePlugin(...) 或一个 { name, mount } 对象）`);
  }
  const shape = candidate as { name?: unknown; mount?: unknown };
  if (typeof shape.name !== 'string' || !PLUGIN_NAME.test(shape.name)) {
    throw new Error(`插件 ${entry} 的名字不合法（需 1-64 位字母数字/下划线/连字符，得到 ${JSON.stringify(shape.name ?? '')}）`);
  }
  if (typeof shape.mount !== 'function') {
    throw new Error(`插件 "${String(shape.name)}"（${entry}）的 mount 不是函数`);
  }
  return { name: shape.name, mount: shape.mount as ExternalPlugin['mount'] };
}
