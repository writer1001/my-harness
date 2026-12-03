# my-harness

一个基于 TypeScript / ESM 的个人 Agent 框架：给定自然语言任务，驱动大模型按需调用工具，
并按预设角色（profile）切换行为。本文档回答「整体怎么运转」；设计原理见 architecture.md。

## 1. 怎么跑

```sh
pnpm install
```

在项目根新建 `config.json`（字段全必填，示例见下；支持 `//` 注释）：

```jsonc
{
  // 多个 LLM 后端，按数组顺序尝试：当前失败自动切下一个
  "llmProviders": [
    {
      "type": "deepseek",
      "baseUrl": "https://api.deepseek.com",
      "model": "deepseek-chat",
      "apiKey": "sk-你的Key",
      "supportsVision": false  // 该模型能否看图；文本模型收到图片会降级成占位文字
    }
  ],

  // 全局默认模型参数（profile 可覆盖）
  "defaults": { "maxTurns": 10, "temperature": 0.7, "topP": 1, "maxTokens": 4096 },

  // 检索后端：固定 Tavily，apiKey 必填（免费额度见 tavily.com）
  "search": { "apiKey": "tvly-你的Key" },

  // 爬取行为（可省略，省略=respect）：robots 是否遵守站点声明；cookiesPath 为登录态文件
  "crawl": { "robots": "respect", "cookiesPath": "input/cookies.txt" },

  // 响应缓存（可省略=开启：6h / 500 条 / 64MB / .cache/web）
  "cache": { "enabled": true, "ttlHours": 6, "maxEntries": 500, "maxMb": 64, "dir": ".cache/web" },

  "profile": "spider",
  "traceDir": "traces"
}
```

```sh
pnpm dsh                           # 交互式对话
pnpm dsh prompt "任务内容"          # 单次任务，答完退出
pnpm dsh trace                     # 列出 trace（标题/会话ID/对话数/时间）
pnpm dsh trace <标题|ID|文件>       # 查看记录
pnpm dsh continue <会话ID>          # 从 trace 重放恢复某会话继续对话
pnpm dsh --help                    # 帮助
```

两条等价入口：`pnpm dsh` 与根目录 `./dsh`。选项：`--config`、`--profile`、`--outputdir`。

## 2. 命令派发

| 分支 | 动作 | 是否要求配置 |
|---|---|---|
| `help` | 打印帮助 | 否 |
| `error` | stderr 报错，退出码 1 | 否 |
| `trace` | 读 trace（列表/查看） | 否 |
| `prompt` | 装配后跑一次任务 | 是 |
| `repl` | 装配后进交互 | 是 |
| `continue` | 重放 trace 后进交互 | 是 |

## 3. 一次任务的完整模块流

1. `cli/parse-args.ts`：argv → `CliParseResult`（可辨识联合，6 分支）。
2. `config/loader.ts`：读 config.json（JSONC）→ `ResolvedConfig`；`--profile`/`--outputdir` 覆盖。
3. `main.ts buildRuntime`：注册插件 → `loadPreset(config.profile)` → `createLLMProvider × llmProviders`
   交给 `LLMProviderRouter` → 建 `Session` + system 消息 → 装配 `AgentLoop`。
4. `runAndRecord`：`compactSession`（超阈值压摘要）→ `agent.run`（追加 user → 循环「问模型 → 执行工具回喂」）。
5. `trace/recorder.ts`：append 一行 run/compact 事件；`writeTodos` 覆盖写 todo 清单。
6. `utils/logger.ts`：正文 stdout、诊断 stderr。

交互改 `chatStream` 逐 token；`continue` 经 `readTraceFile` + `replayHistory` 重放整份日志重建窗口（run 追加、compact 替换）。

## 4. 模块依赖

```
main.ts                         装配 + 派发
 ├─ cli/                     parse-args / help / banner / trace
 ├─ config/                  schema + loader（JSONC、全必填）
 ├─ preset/                  registry + plugin + builtin-plugins + load
 │    └─► implementations/tools/
 ├─ core/agent-loop/         编排 + 独立压缩（compact.ts）
 │    ├─► implementations/session/   窗口
 │    ├─► implementations/llm/       基类+工厂+路由+脚本驱动
 │    └─► implementations/tools/     工具（只经 Tool 接口）
 ├─ trace/                   recorder + reader
 ├─ types/                   全类型
 └─ utils/                   logger / zod-to-schema / html-cleaner / display / private-ip / jsonc
                           / project-root / arguments / usage / cookies / markdown

implementations/tools/ 另依赖 implementations/cache/（响应缓存）与 utils/cookies；
产物目录规则集中在 tools/output-layout（布局）+ tools/manifest（记账），写文件类工具均走它。
```

## 5. 目录与文件

| 项 | 作用 |
|---|---|
| `dsh` | 脚本入口：解析自身路径，用项目内 tsx 直跑 src/main.ts |
| `config.json` | 全局配置（全必填） |
| `profiles/` | 角色预设：systemPrompt + tools + 覆盖项 + context |
| `traces/` | trace JSONL（v2） |
| `.cache/` | 网络响应缓存（命中不发请求；config cache.dir） |
| `traces/session/` | todo 清单（continue 恢复用） |
| `output/` | 产物目录：零散按类型入 `output/<类型>/`，批量入 `output/jobs/<任务>/<类型>/`，账本 `manifest.jsonl` |
| `input/` | 用户导入素材，input-read 只读 |
| `package.json` | ESM；运行依赖 zod + cheerio + linkedom + @mozilla/readability + jsonc-parser + marked + marked-terminal + playwright |
| `tsconfig.json` | strict 全家桶；rootDir=src、outDir=dist |

## 6. 模块导航

| 模块 | 一句话 |
|---|---|
| types | 纯类型契约 |
| utils | 纯函数 + 输出纪律 + SSRF/JSONC/项目根 |
| session | 对话历史窗口 |
| agent-loop | 编排 + 独立压缩 |
| llm | wire 翻译 + 工厂 + 路由器 + mock/replay |
| tools | 工具实现 + 路径安全 + 产物布局/清单 |
| cache | 文本响应磁盘缓存（TTL + 淘汰） |
| preset | 插件化与组合解析 |
| config | 配置与校验 |
| cli | 命令解析与呈现 |
| trace | 落盘、查阅、重放与恢复 |

## 7. 质量命令

```sh
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest run
```
