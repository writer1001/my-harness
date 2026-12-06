# my-harness

一个基于 TypeScript / ESM 的个人 Agent 框架：给定自然语言任务，驱动大模型按需调用工具，
并按预设角色（profile）切换行为。本文档回答「整体怎么运转」；设计原理见 architecture.md。

## 1. 怎么跑

```sh
pnpm install
pnpm exec playwright install chromium   # 可选：web-render 动态页需要（root 下还需 apt install libnss3 libnspr4）
```

外部二进制依赖（按需）：`yt-dlp` + `ffmpeg`（media-download 媒体下载）、Chromium
（web-render，缺二进制时工具会给出安装指引报错）。纯搜索/抓取/文件类工具无外部依赖。

在项目根新建 `config.json`（核心字段必填，`crawl`/`cache` 块可省略；支持 `//` 注释，模板见 config.example.json）：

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

  // trace 行为（可省略，省略=开启）：首轮结束后 AI 自动给会话起标题（关闭则保留 session_N 默认名）
  "trace": { "autoTitle": true },

  // 响应缓存（可省略=开启：6h / 500 条 / 64MB / .cache/web）
  "cache": { "enabled": true, "ttlHours": 6, "maxEntries": 500, "maxMb": 64, "dir": ".cache/web" },

  "profile": "spider",
  "traceDir": "traces"
}
```

```sh
pnpm dsh                           # 交互式对话
pnpm dsh prompt "任务内容"          # 单次任务，答完退出
pnpm dsh preview                   # 离线目检输出效果（合成数据，零网络零模型；`preview block` 一次性）
pnpm dsh trace                     # 列出 trace（默认名 session_N，首轮后 AI 自动改题）
pnpm dsh trace <标题|ID|文件>       # 查看记录
pnpm dsh trace rename <目标> <新标题>  # 手改名（优先于 AI 名；含空格请引号）
pnpm dsh trace remove <目标> ...    # 删会话记录与 todo 侧车（不碰 output/ 产物）
pnpm dsh cache stat                # 响应缓存条目数/体积（需 config）
pnpm dsh cache clear               # 清空响应缓存（需 config）
pnpm dsh panel                     # 本地工作面板（http://127.0.0.1:10101：会话时间线/网页跑任务/产物播放/素材/缓存/todo/设置）
pnpm dsh continue <会话ID>          # 从 trace 重放恢复某会话继续对话
pnpm dsh --help                    # 帮助
```

两条等价入口：`pnpm dsh` 与根目录 `./dsh`。选项：`--config`、`--profile`、`--outputdir`、`--port`（面板）。

## 2. 命令派发

| 分支 | 动作 | 是否要求配置 |
|---|---|---|
| `help` | 打印帮助 | 否 |
| `error` | stderr 报错，退出码 1 | 否 |
| `preview` (stream/block) | 渲染管线目检（同一套组件，合成数据） | 否 |
| `trace` (list/show/rename/remove) | 读追写 trace 文件（rename/remove 追加 meta/删文件，不碰产物） | 否（目录由 `--outputdir` 定） |
| `cache` (stat/clear) | 响应缓存查看/清理（只删缓存目录内 *.json） | **是**（缓存目录由 config 定） |
| `panel` | 本地工作面板（127.0.0.1:10101，Ctrl+C 停）：时间线懒加载/网页内跑任务（同步非流式）/改名删除/产物播放/缓存设置 | **是**（traceDir/cache/llmProviders 由它定） |
| `prompt` | 装配后跑一次任务（首轮后 AI 命名） | 是 |
| `repl` | 装配后进交互 | 是 |
| `continue` | 重放 trace 后进交互（不重新命名） | 是 |

## 3. 一次任务的完整模块流

1. `cli/parse-args.ts`：argv → `CliParseResult`（可辨识联合，8 类分支）。
2. `config/loader.ts`：读 config.json（JSONC）→ `ResolvedConfig`；`--profile`/`--outputdir` 覆盖。
3. `app/runtime.ts buildRuntime`（main 只做解析→配置→派发）：注册插件 → `loadPreset(config.profile)`
   → `createLLMProvider × llmProviders` 交给 `LLMProviderRouter` → 建 `Session` + system 消息 → 装配 `AgentLoop`。
4. `app/runtime.ts runAndRecord`：新会话首轮落默认名 session_N → `compactSession`（超阈值压摘要）
   → `agent.run`（追加 user → 每轮发送前经折叠投影 `projectForModel`：超出新鲜窗口的工具结果替换为 stub，
   Session/Trace 仍存全量 → 循环「问模型 → 执行工具回喂」）→ 首轮后 AI 命名（autoTitle）。
5. `trace/recorder.ts`：append 一行 run/compact 事件；`writeTodos` 覆盖写 todo 清单。
6. `utils/logger.ts`：正文 stdout、诊断 stderr。

交互改 `chatStream` 逐 token；`continue` 经 `readTraceFile` + `replayHistory` 重放整份日志重建窗口（run 追加、compact 替换、meta 只供标题）。

会话命名：新会话首轮先落默认名 `session_N`（定名落盘，删除不扰已存名）；首轮成功后若
`trace.autoTitle`（缺省开）则 harness 发一次小调用总结 AI 名；`trace rename` 手改名优先。
定位纪律：文件路径 > 会话 ID > 标题（同名歧义拒绝并列候选）。

## 4. 模块依赖

```
main.ts                         瘦入口：解析 → 配置 → 派发
 ├─ app/runtime/               装配（buildRuntime）+ 一轮任务记账（runAndRecord）
 │    ├─► cli/                 parse-args / help / banner / repl / trace / turn-view（过程播报）
 │    ├─► config/              schema + loader（JSONC；核心必填，crawl/cache 可省略）
 │    ├─► preset/              registry + plugin + builtin-plugins + load（装配 tools/cache）
 │    ├─► core/agent-loop/     编排 + 独立压缩（compact）+ 发送期折叠（fold）
 │    │    └─► implementations/session/   窗口与消息工厂（核心层唯一许可，见 §6）
 │    └─► trace/               recorder + reader
 ├─ panel/                     本地工作面板（main 直接派发）：复用 app/runtime、cli 的呈现函数与 trace/manifest/cache
 ├─ implementations/           session 窗口 / llm 后端（唯一知道 HTTP 与 wire）/ tools 工具 / cache
 └─ types/                     全类型（含 RobotsPolicyMode / CacheConfig 契约）

implementations/tools/ 按域分目录：web / download / fs / agent / support（横切护栏：
safe-fetch、robots、path-safety、private-ip）与共用设施（tool-args、read-cap）；
另依赖 implementations/cache/（响应缓存）与 utils/（logger、truncate、format、
zod-to-schema、cookies 等）。
产物目录规则集中在 tools/support/output-layout（布局）+ tools/support/manifest（记账），
写文件类工具均走它。
```

## 5. 目录与文件

| 项 | 作用 |
|---|---|
| `dsh` | 脚本入口：解析自身路径，用项目内 tsx 直跑 src/main.ts |
| `config.json` | 全局配置（核心必填；crawl/cache 可省略；模板 config.example.json） |
| `test/` | 32+ 测试文件（vitest；随仓库提交，`pnpm test` 跑） |
| `profiles/` | 角色预设：systemPrompt + tools + 覆盖项 + context |
| `traces/` | trace JSONL（meta/run/compact 三类事件，run 带 folded 折叠水位）；todo 侧车在 `traces/todo/` |
| `.cache/` | 网络响应缓存（命中不发请求；config cache.dir） |
| `traces/session/` | todo 清单（continue 恢复用） |
| `output/` | 产物目录：零散按类型入 `output/<类型>/`，批量入 `output/jobs/<任务>/<类型>/`，账本 `manifest.jsonl` |
| `input/` | 用户导入素材，input-read 只读 |
| `src/panel/` | 工作面板（`dsh panel`）：会话时间线/产物播放/缓存/todo，只绑 127.0.0.1 |
| `package.json` | ESM；运行依赖 zod + cheerio + linkedom + @mozilla/readability + jsonc-parser + marked + marked-terminal + playwright + unpdf + mammoth |
| `tsconfig.json` | strict 全家桶；rootDir=src、outDir=dist |

## 6. 模块导航

| 模块 | 一句话 |
|---|---|
| types | 纯类型契约（含 RobotsPolicyMode / CacheConfig） |
| utils | 纯函数 + 输出纪律 + 截断/体量口径 |
| app | 装配、命名与执行记账（runtime/title） |
| session | 对话历史窗口 |
| agent-loop | 编排 + 独立压缩 |
| llm | wire 翻译 + 工厂 + 路由器 + mock/replay |
| tools | 工具实现 + 路径安全 + 产物布局/清单 |
| cache | 文本响应磁盘缓存（TTL + 淘汰） |
| preset | 插件化与组合解析 |
| config | 配置与校验 |
| cli | 命令解析与呈现 |
| panel | 本地工作面板（网页读写 trace/产物/缓存/todo） |
| trace | 落盘、查阅、重放与恢复 |

## 7. 质量命令

```sh
pnpm typecheck     # tsc --noEmit（仅 src）
pnpm typecheck:all # src + test 同受 strict 类型门禁（tsconfig.test.json）
pnpm test          # vitest run
```
