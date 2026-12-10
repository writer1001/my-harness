# plugins/ —— 外部插件

放在这里的目录会被框架装载成插件。约定只有一条：**每个一级子目录是一个插件**，目录里
要有 `index.ts`（或 `index.js` / `plugin.ts` / `plugin.js`），并默认导出一个插件对象。

启用与否写在配置里（`pluginDirs`，见项目根 README）：**留空即完全不装载**。这是必须的
显式开关——外部插件是与框架同权限的代码，它能读项目文件、发任意请求、起子进程，框架
不拦也不沙箱。个人自用工具选择信任自己的代码，但把这份信任留成可见的开关。

## 怎么写

```ts
import { z } from 'zod';
import { definePlugin, defineTool, parseArgs } from '../../src/plugin/sdk.js';

export default definePlugin('my-site', (services) => [
  defineTool({
    name: 'my-site-read',
    description: '模型看到的工具说明：什么时候该用它、返回什么',
    parameters: z.object({ url: z.string().min(1).describe('要读的页面') }),
    timeoutMs: 60_000,
    async execute(args, context, svc) {
      const parsed = parseArgs(myParams, args);
      if (!parsed.ok) {return parsed;}
      const page = await svc.fetchText((parsed.data as { url: string }).url, {
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
      });
      if (!page.ok) {return { ok: false, error: `取回失败：${page.error}` };}
      return { ok: true, data: page.body.slice(0, 2000) };
    },
  }),
]);
```

`src/plugin/sdk.ts` 是插件与核心之间**唯一的合法接触点**。不要深路径引用 `src/` 内部模块：
内部文件随时会重构，而插件不会跟着改，那时它会静默装载失败，报错现场离根因很远。

## 该守的规矩

工具契约与内置工具完全相同（见 `src/implementations/tools/README.md`）：

- 参数必须先自校验——模型给的参数不可信，且校验失败要回一句它能照着改的说明。
- 预期内的失败返回 `{ ok: false, error }`，**不要抛异常**。抛了会被编排层当成框架 bug 处理。
- 实例长生命周期，不存每次调用的可变状态。要缓存请缓存"跨调用有效"的东西（如规则、指纹）。
- 取回一律走 `services.fetchText`：SSRF 逐跳校验、协议白名单、体积闸门、代理传递都在核心
  一处定好了。自己拿 `fetch` 就是绕过这些闸门。
- 结果体积要自觉收敛（截断、只回字段、落盘后回路径），否则发送期会把它折叠成占位说明。
- 新工具要在 `src/core/agent-loop/fold.ts` 的重取分级表里登记一句，否则模型看到的折叠提示
  会是"未登记，不保证能取回"。

## 装载行为

- 目录按配置顺序、目录内按名字排序装载；重名（与内置或彼此）会让**整批装载失败并回滚**，
  不会留下"配置里没启用却能被调用"的残余工具。
- 插件目录不存在只诊断不致命；单个插件入口文件缺失会诊断并跳过。
- 装载失败时报错会带上具体文件路径——装配期只拿得到一个目录名，不写路径根本查不下去。

## 现有插件

| 目录 | 工具 | 说明 |
|---|---|---|
| `arxiv/` | `arxiv-search` | arxiv 公开预印本检索：标题/作者/日期/分类/摘要/PDF 链接。论文类任务的前置能力 |
