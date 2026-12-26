/**
 * plugin-load.test.ts —— 外部插件的装载通路与回滚
 *
 * 分两层：装载器用**零 import 的手搓插件对象**（临时目录在项目外，任何相对 import 都碰不到
 * 核心代码，硬要拼绝对路径只会让测试依赖环境布局）；sdk 的 definePlugin/defineTool 由测试
 * 文件直接 import 单测。arxiv 插件那条完整链路交给真机端到端验证，那里才有真解析器。
 *
 * 装载器要钉住四条承诺：能装上并拆干净、形状不对就明确拒、**半途失败整体退回装载前**、
 * 目录不能逃出项目根。第三条最重要：残余工具比直接失败难查得多。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { loadExternalPlugins } from '../../src/plugin/load.js';
import { definePlugin, defineTool, parseArgs, type PluginServices } from '../../src/plugin/sdk.js';
import { ToolRegistry } from '../../src/preset/registry.js';
import type { MountContext } from '../../src/preset/builtin-plugins.js';
import type { ResolvedConfig } from '../../src/config/loader.js';

const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** 记录调用的假服务面：同时用来证明"插件真的拿到了装载层给的那一份"。 */
function spyServices(body = '{"ok":1}'): { services: PluginServices; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    services: {
      fetchText: async (url) => {
        urls.push(url);
        return { ok: true, status: 200, body, finalUrl: url, contentType: 'application/json' };
      },
    },
  };
}

async function pluginRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-plugins-'));
  created.push(dir);
  return dir;
}

/** 写一个插件目录：root/name/index.js。 */
async function writePlugin(root: string, name: string, source: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  const entry = join(dir, 'index.js');
  await writeFile(entry, source, 'utf8');
  return entry;
}

/**
 * 手搓插件源码：工厂参数即挂载上下文，因此 services 从 ctx 上取。
 * 参数化只为了让重名、多插件这些用例能复用同一份形状。
 */
function pluginSource(pluginName: string, toolName: string): string {
  return `
export default {
  name: ${JSON.stringify(pluginName)},
  mount(registry) {
    const dispose = registry.register(${JSON.stringify(toolName)}, (ctx) => ({
      name: ${JSON.stringify(toolName)},
      description: '测试用插件工具',
      parameters: { type: 'object', properties: {} },
      async execute(args, context) {
        const r = await ctx.services.fetchText('https://plugin.test/' + encodeURIComponent((args && args.q) || 'x'));
        return r.ok ? { ok: true, data: 'body=' + r.body } : { ok: false, error: r.error };
      },
    }));
    return () => dispose();
  }
};
`;
}

/** 最小挂载上下文：插件装载只用到 services 与 root，config 字段留空形状。 */
function fakeContext(services: PluginServices, root = '/tmp/whatever'): MountContext {
  const config = {
    pluginDirs: [], crawlRobots: 'respect', crawlSession: true, traceAutoTitle: false,
    memoryDir: 'memory', memoryIndexMaxChars: 3000,
  } as unknown as ResolvedConfig;
  return { ...config, services, root };
}

describe('loadExternalPlugins 成功路径', () => {
  it('装载、解析出可用工具、并真的用上注入的服务面；注销后不留残', async () => {
    const root = await pluginRoot();
    await writePlugin(root, 'good', pluginSource('good', 'good-search'));
    const registry = new ToolRegistry<MountContext>();
    const { services, urls } = spyServices('{"hit":42}');

    const loaded = await loadExternalPlugins({ dirs: ['.'], root, registry, services });
    expect(loaded.names).toEqual(['good']);
    expect(loaded.entries).toHaveLength(1);
    expect(registry.names()).toContain('good-search');

    const tool = registry.resolve('good-search', fakeContext(services));
    const r = await tool.execute({ q: 'hello' }, { sessionId: 's' });
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.data).toBe('body={"hit":42}');}
    expect(urls).toEqual(['https://plugin.test/hello']);   // 注入的服务面，不是真网络

    loaded.dispose();
    expect(registry.names()).not.toContain('good-search');
  });

  it('pluginDirs 为空即完全不装载（信任开关的缺省状态）', async () => {
    const registry = new ToolRegistry<MountContext>();
    const loaded = await loadExternalPlugins({ dirs: [], root: '/nowhere', registry, services: spyServices().services });
    expect(loaded.names).toEqual([]);
    expect(() => loaded.dispose()).not.toThrow();
    expect(registry.names()).toEqual([]);
  });

  it('同一目录多个插件全部装载；不存在的目录只诊断不致命', async () => {
    const root = await pluginRoot();
    await writePlugin(root, 'a', pluginSource('alpha', 'a-tool'));
    await writePlugin(root, 'b', pluginSource('beta', 'b-tool'));
    const registry = new ToolRegistry<MountContext>();
    const loaded = await loadExternalPlugins({
      dirs: ['.', 'not-exist-dir'], root, registry, services: spyServices().services,
    });
    expect([...loaded.names].sort()).toEqual(['alpha', 'beta']);
    expect([...registry.names()].sort()).toEqual(['a-tool', 'b-tool']);
  });

  it('非标识符形态的子目录被忽略（不把 .git、缓存目录当插件）', async () => {
    const root = await pluginRoot();
    await mkdir(join(root, '.git'), { recursive: true });
    await mkdir(join(root, 'has space'), { recursive: true });
    await writePlugin(root, 'real', pluginSource('real', 'real-tool'));
    const registry = new ToolRegistry<MountContext>();
    const loaded = await loadExternalPlugins({ dirs: ['.'], root, registry, services: spyServices().services });
    expect(loaded.names).toEqual(['real']);
  });
});

describe('装载失败必须整体回滚（残余工具比失败更难查）', () => {
  it('第二个插件与已登记工具重名：第一个也不留下，错误点名冲突', async () => {
    const root = await pluginRoot();
    await writePlugin(root, 'first', pluginSource('first', 'shared-name'));
    await writePlugin(root, 'second', pluginSource('second', 'shared-name'));
    const registry = new ToolRegistry<MountContext>();
    registry.register('builtin-x', () => ({
      name: 'builtin-x', description: '', parameters: {}, execute: async () => ({ ok: true, data: '' }),
    }));

    await expect(loadExternalPlugins({ dirs: ['.'], root, registry, services: spyServices().services }))
      .rejects.toThrow('shared-name');
    expect(registry.names()).toEqual(['builtin-x']);   // 装载前状态一分不少一分不多
  });

  it('第二个插件 mount 自己抛错：第一个已注册的工具同样退回', async () => {
    const root = await pluginRoot();
    await writePlugin(root, 'ok', pluginSource('ok', 'ok-tool'));
    await writePlugin(root, 'bad', 'export default { name: \'bad\', mount: () => { throw new Error(\'插件内部挂载失败\'); } };\n');
    const registry = new ToolRegistry<MountContext>();

    await expect(loadExternalPlugins({ dirs: ['.'], root, registry, services: spyServices().services }))
      .rejects.toThrow('插件内部挂载失败');
    expect(registry.names()).toEqual([]);
  });
});

describe('入口形状校验（动态 import 是边界）', () => {
  it('没有默认导出 → 报错并带上具体文件路径', async () => {
    const root = await pluginRoot();
    const entry = await writePlugin(root, 'nolfault', 'export const thing = 1;\n');
    await expect(loadExternalPlugins({
      dirs: ['.'], root, registry: new ToolRegistry<MountContext>(), services: spyServices().services,
    })).rejects.toThrow(entry);
  });

  it('mount 不是函数、名字非法 → 各自拒得明明白白', async () => {
    const services = spyServices().services;

    const rootA = await pluginRoot();
    await writePlugin(rootA, 'badmount', 'export default { name: "ok", mount: 42 };\n');
    await expect(loadExternalPlugins({ dirs: ['.'], root: rootA, registry: new ToolRegistry<MountContext>(), services }))
      .rejects.toThrow('mount 不是函数');

    const rootB = await pluginRoot();
    await writePlugin(rootB, 'badname', 'export default { name: "bad name!", mount: () => () => {} };\n');
    await expect(loadExternalPlugins({ dirs: ['.'], root: rootB, registry: new ToolRegistry<MountContext>(), services }))
      .rejects.toThrow('名字不合法');
  });

  it('入口语法坏掉 → 报错指向该文件而不是整个装载哑火', async () => {
    const root = await pluginRoot();
    const entry = await writePlugin(root, 'broken', 'export default { name: "x", mount: ( => {};\n');
    await expect(loadExternalPlugins({ dirs: ['.'], root, registry: new ToolRegistry<MountContext>(), services: spyServices().services }))
      .rejects.toThrow(entry);
  });

  it('目录里没有入口文件 → 诊断跳过，不算失败', async () => {
    const root = await pluginRoot();
    await mkdir(join(root, 'empty-plugin'), { recursive: true });
    const registry = new ToolRegistry<MountContext>();
    const loaded = await loadExternalPlugins({ dirs: ['.'], root, registry, services: spyServices().services });
    expect(loaded.names).toEqual([]);
    expect(registry.names()).toEqual([]);
  });
});

describe('插件目录不得逃出项目根', () => {
  for (const [dir, label] of [['../outside', '上级目录'], ['/etc', '绝对路径'], ['C:\\plugins', '盘符'], ['   ', '空白']] as Array<[string, string]>) {
    it(`${label} 一律拒绝`, async () => {
      const root = await pluginRoot();
      await expect(loadExternalPlugins({
        dirs: [dir], root, registry: new ToolRegistry<MountContext>(), services: spyServices().services,
      })).rejects.toThrow('插件目录');
    });
  }
});

describe('sdk 的插件声明辅助', () => {
  const params = z.object({ q: z.string().min(2) });

  it('defineTool 从 zod 派生对外声明，并保留自声明的挂钟截止', async () => {
    const tool = defineTool({
      name: 'x', description: 'd', parameters: params, timeoutMs: 4_000,
      execute: async () => ({ ok: true, data: 'done' }),
    })({ fetchText: async () => ({ ok: true, status: 200, body: '', finalUrl: '', contentType: '' }) });
    expect(tool.timeoutMs).toBe(4_000);
    expect(tool.parameters.properties?.['q']).toBeDefined();
    expect((await tool.execute({ q: 'ok' }, { sessionId: 's' })).ok).toBe(true);
  });

  it('参数不合法时回喂失败而不是抛异常（与内置工具同一条纪律）', async () => {
    const tool = defineTool({
      name: 'x', description: 'd', parameters: params,
      execute: async (args, _ctx, services) => {
        const parsed = parseArgs(params, args);
        if (!parsed.ok) {return parsed;}
        return (await services.fetchText('https://x.test/' + parsed.data.q)).ok
          ? { ok: true, data: 'fetched' } : { ok: false, error: 'no' };
      },
    })({ fetchText: async () => ({ ok: true, status: 200, body: '', finalUrl: '', contentType: '' }) });

    const bad = await tool.execute({ q: 'a' }, { sessionId: 's' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {expect(bad.error).toContain('Invalid arguments');}
    // 未知键同样显式拒绝：插件与内置工具不该有两种失败行为
    expect((await tool.execute({ q: 'abc', extraKey: 1 }, { sessionId: 's' })).ok).toBe(false);
  });

  it('definePlugin 挂载的注销器会拆掉它注册的全部工具', () => {
    const registry = new ToolRegistry<MountContext>();
    const plugin = definePlugin('p', [
      { name: 'p-one', create: () => ({ name: 'p-one', description: '', parameters: {}, execute: async () => ({ ok: true, data: '' }) }) },
      { name: 'p-two', create: () => ({ name: 'p-two', description: '', parameters: {}, execute: async () => ({ ok: true, data: '' }) }) },
    ]);
    const dispose = plugin.mount(registry);
    expect(registry.names()).toEqual(['p-one', 'p-two']);
    dispose();
    expect(registry.names()).toEqual([]);
  });
});
