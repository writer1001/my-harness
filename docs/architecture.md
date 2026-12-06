# my-harness 架构说明

## 1. 目标与技术栈

以自然语言驱动大模型调用工具，构成一个可运行、可展示、可长期使用的个人 Agent 框架。
技术栈：TypeScript（strict）、ESM、Node ≥ 20（开发 Node 26）、pnpm、Zod（运行时校验）、
tsx（直跑）、vitest（测试）。运行时依赖：zod、cheerio、linkedom、@mozilla/readability、jsonc-parser、
marked、marked-terminal、playwright（动态页渲染，需 `pnpm exec playwright install chromium` 下浏览器）。

## 2. 数据流

### 2.1 单次任务（`dsh prompt "…"`）

```
parseArgs → CliParseResult（可辨识联合，6 分支）
  → loadConfig → ResolvedConfig（核心字段必填，crawl/cache 可省略；命令行 --profile/--outputdir 覆盖）
  → app/runtime buildRuntime：
      ToolRegistry + mountBuiltinPlugins（注册 17 个工具工厂）
      loadPreset(config.profile)（profiles/*.json → systemPrompt + 工具实例 + 覆盖项 + context）
      createLLMProvider × llmProviders → LLMProviderRouter（多后端按序尝试，失败切备选）
      Session + system 消息
  → app/runtime runAndRecord：
      新会话首轮：追加 meta 默认名 session_N
      compactSession（历史超阈值则压缩，摘要调用用量并入本轮）
      agent.run(input)：append user → 循环 { 发送前折叠投影（旧工具结果→stub，史实存全量）→ llm.chat → 有工具调用则执行并回喂，无则收敛 }
      → autoTitle（配置开启时）：小调用总结标题，成功则追加 meta(auto)
  → recordRun（append 一行 run 事件，含本轮消息增量与 folded 折叠水位）→ writeTodos（覆盖写 todo 清单）
  → writeAnswer(text) → stdout；进度/错误 → stderr
```

### 2.2 交互（`dsh`）与继续（`dsh continue <id>`）

- 交互：同一套装配；循环内 `llm.chatStream` 逐 token，工具执行期间 stderr 走 spinner；
  每轮/每工具的结构化播报（耗时、token、搜索词、体量）经 AgentEvent 事件流交 `cli/turn-view`
  渲染到 stderr——stdout 仍只有正文，重定向不受影响。
- 继续：`readTraceFile` 读整份日志 → `replayHistory` 重放（run 追加、compact 替换）得到最新窗口
  （含摘要、不含原始 system）→ 新建 Session 恢复；凭最后一条 run 的 `profileName` 恢复原角色；
  `--profile` 可换角色。todo 由 `readTodos` 从 `traces/session/<id>.todo.json` 恢复。

## 3. 分层

自内向外，越往内越稳定、越不依赖具体实现：

| 层 | 目录 | 职责 | 能依赖什么 |
|---|---|---|---|
| 契约层 | `types/` | 纯类型（含 ContextConfig、RobotsPolicyMode、CacheConfig），无运行时逻辑 | 无 |
| 纯函数层 | `utils/` | 纯函数 + 输出纪律 + 截断/体量/列宽口径 + JSONC/项目根判定 | 仅 Node 内建 / Zod |
| 领域落地 | `implementations/session、llm、tools、cache` | 窗口、模型后端（基类+工厂+路由+脚本驱动）、工具动作、响应缓存；tools 内按域分子目录（web/download/fs/agent/support） | types、utils |
| 编排层 | `core/agent-loop/` | 只依赖接口编排；压缩为独立纯函数 | 仅 types 接口、session 接口 |
| 装配层 | `preset/`、`config/` | 能力与配置组合成可运行 Agent | types、utils、tools |
| 进程边界 | `app/`、`cli/`、`panel/`、`trace/`、`main.ts` | 装配、命名与执行记账（app）、命令行与呈现、本地工作面板（panel）、落盘 | 各层 |

`AgentLoop` 只依赖 `LLMProvider` / `Session` / `Tool`，永远不 import 具体 Provider 或工具类；
具体实现仅在 `app/runtime.buildRuntime` 装配（main.ts 只做解析→配置→派发）。压缩由
`core/agent-loop/compact.ts` 独立承担，不侵入编排。config 与 tools 不互引：共享词汇
（RobotsPolicyMode、CacheConfig）住 `types/`，两边各自向下依赖。

## 4. 设计原则

1. **依赖倒置**：上层只依赖接口，具体实现由入口点注入。
2. **单一事实来源**：真实对话历史只在 Trace；Session 是窗口（内存投影）。
3. **默认值属配置**：config.json 核心字段必填，代码不设业务默认常量（cache/crawl/trace 块缺省行为在 loader 内定义并文档化）；profile 只做角色覆盖。
4. **输出纪律**：stdout 只承载正文，stderr 承载诊断；`> report.md` 才正确。正文 Markdown 仅在
   stdout 连终端时渲染为终端样式，重定向时原样输出（见 utils/markdown）。
5. **边界校验**：模型参数、网络 JSON、config/profile 文件用 Zod 校验；进程内信任类型。
6. **注册即副作用**：`register()` 返回注销器，mount/unmount 对称。
7. **安全护栏集中**：碰路径的工具共用 `tools/support/path-safety`（含 withinRoot 闸门）；
   SSRF 判定集中在 `tools/support/private-ip`，跟随重定向的 fetch/download/site-crawl
   统一经 `tools/support/safe-fetch` 逐跳校验；robots 策略集中在 `tools/support/robots`
   （解析+缓存），检查面覆盖 web-fetch/web-render/site-crawl/file-download（bulk-fetch
   随 file-download 继承），是否启用由 config `crawl.robots` 决定（用户开关，模型不可翻转）。
8. **产物有布局**：写文件的工具不各自发明目录，统一走 `tools/support/output-layout`
   （零散=output/<类型>/，批量=output/jobs/<任务>/<类型>/）并记 `output/manifest.jsonl`。
9. **回喂口径单一**：参数校验失败前缀（`tools/support/tool-args`）、截断标注
   （`utils/truncate`）、体量格式（`utils/format`）、读入前体积闸门（`tools/support/read-cap`）
   各只有一处定义，工具不得手写同类样板。

## 5. 关键概念

- **Message（片段化）**：`content` 恒为 `MessagePart[]`；文本/工具调用/工具结果统一为片段。
- **Session（窗口）**：给模型看的上下文；`append` 是过程内唯一修改器，`compact` 是过程外压缩。
- **Trace（真历史）**：只追加的 JSONL，三类事件：meta（标题声明，读时取最后一条）、run（v2 含 profileName/usage/toolCallsCount）、compact。
- **会话命名（三级覆盖链）**：新会话首轮先落默认序列名 `session_N`（分配时扫描既有 meta 取最大序号+1，
  定名**落盘**而非读取时现算——读取时算会因删除集体前移，按名定位指错）；首轮成功后若 config
  `trace.autoTitle`（缺省开）则由 harness 发小调用总结 AI 名（同 ChatGPT 路线：框架命名而非模型调工具，
  失败静默保默认名）；用户 `dsh trace rename` 追加 manual 名。优先级 manual > auto > session_N，
  实现为"最后一条 meta 生效"，符合只追加纪律。定位规则：文件路径 > 会话 ID > 标题；同名歧义拒绝并列候选。
- **回放（replay）**：按记录的 run/compact 事件重演以重建窗口；落地为 `replayHistory`（run 追加、compact 替换）。
- **AgentLoop（编排）**：思考→行动→观察，累计 usage 与 toolCallsCount。
- **Taylor 能力缝合（capability seam）**：服务定义 / 服务提供 / 消费者三角色成组（search、shell、llm）。
- **LLMProvider（唯一知道 wire）**：领域类型与厂商 payload 双向翻译；OpenAICompatibleProvider 为公共实现。
- **LLMProviderRouter（故障转移）**：多后端按数组顺序尝试；流式已产出增量则不切换。
- **ScriptedLLMProvider（mock/replay）**：脚本驱动、不连 API，供离线测试。
- **compactSession（压缩）**：超阈值把更早消息总结成摘要、改写窗口；摘要不进 Trace，continue 时由 compact 事件重建。
- **产出清单（manifest）**：`output/manifest.jsonl`，每个成功产物一行（URL/路径/字节/类型/作业），
  用于去重（同 URL 已下过即复用）与盘点；写失败只降级为诊断，绝不打断下载。
- **工作面板（panel）**：`dsh panel` 起的 127.0.0.1 网页（node:http，零新依赖零构建）：
  会话时间线（骨架 SSR + 工具结果两段式懒加载 + 折叠徽标 + 右缘圆点轨道）、**面板内跑任务**
  （POST /api/run 同步非流式，现场 buildRuntime+重放续跑，等价网页版 prompt/continue）、
  产物播放（只列在盘、job→kind 分组同目录树、来源=产生会话回跳、不显来源工具；img/audio/video/pdf
  交给浏览器，panelPath 双闸作用在**归一化后的落点**，Range 支持拖动）、素材/todo 管理、**设置页**
  （config.json 全字段：providers 只读掩码，其余 jsonc 局部回写）；列表页统一字段筛选与
  分页（GET query，无 JS 可用）。操作与 CLI 同源同语义（run/rename/remove/clear 调同一批函数）。
  安全边界三条：只绑 127.0.0.1 且逐请求校 Host 与非 GET 来源（挡页面驱动的 CSRF 与 DNS 重绑）；
  模型 markdown 只能经 `panel/sanitize` 净化入页（原始 HTML 转义、链接协议白名单）并叠页面 CSP；
  文件路由白名单判定不得基于原始串首段（`output/../config.json` 必须 403）。
- **折叠投影（fold / stub）**：发送前把超出"新鲜窗口"（config `defaults.toolFreshTurns`，缺省 1 轮）
  的大工具结果替换为 stub（元信息+首段引文+按来源分级的重取指引：web 类"重发即缓存命中"、
  本地类"可重读"、shell 类"已失效，结论应在回答里"）。三条纪律：只作用于发送（Session/Trace
  存全量）、确定性（stub 不含时钟/随机量，跨进程重放字节一致，DeepSeek 前缀缓存只在新鲜边界
  分叉）、只动 tool_result 正文（toolCallId 保留，wire 合法）。末次折叠 id 写入 run 记录（`folded`）
  作"模型所见"水位。背景：无状态 API 每轮重发全窗，工具结果全文驻留使累计输入随轮数平方增长
  （实测 9 轮 ↑247k）；小结果（<1500 字符）不折。配套：web-fetch `offset` 翻页、site-crawl 逐页
  写入缓存——折叠后重取零网络。systemPrompt 据此要求"先提炼落盘、再引用笔记"。
- **响应缓存（ResponseCache）**：文本类 GET/2xx 响应落盘（`.cache/web/<hash>.json`），强新鲜期内
  直接命中；过期后若存有服务器指纹（ETag/Last-Modified）则发**条件请求**再验证，304 即零流量
  确认未变并刷新时间窗；再验证失败降级用旧副本。配置 `cache` 控制。
- **URL 规范化去重**：爬取循环里判"见过没有"前先归一（剥 fragment、去 utm_/spm 跟踪参数、
  大小写）；尾斜杠不动——/p 与 /p/ 可能是不同资源（落地为 site-crawl 的 normalizeUrl）。
- **frontier（待爬队列）**：爬取循环的 BFS 队列，配合 visited 集合与深度/广度/总数三重限幅；
  robots 检查在入队前——禁入路径一个包都不发。
- **多模态门控（supportsVision）**：模型声明能否看图；不支持时图片片段降级为文字占位。
- **preset / profile**：preset 是代码层机制，profile 是数据层文件。

## 6. 生命周期

真实历史只在 Trace（磁盘，只追加）；Session 是窗口（内存），运行间可被压缩；AgentLoop 无状态；
Tool / LLMProvider 为长生命周期、不持每次调用状态；LLMProviderRouter 按请求临时遍历后端、不缓存粘性。

## 7. 已知技术债（当前时点）

1. 摘要身份靠 `metadata.kind === 'summary'` 隐式约定，未形式化为常量/枚举。
2. `readTraceFile` 遇写了一半的坏行会整体抛错（fail-loud，不会静默坏数据）。
3. `isPrivateTarget` 是「解析一次判一次」，不防 DNS rebinding（TOCTOU）；safeFetch 已堵
   「重定向指向内网」通道，但逐跳解析间仍存在 rebinding 窗口；media-download 只能首跳校
   （yt-dlp 内部重定向不可控）；登录态站点（cookie）本期不支持。
4. continue 每次全量重放 trace，会话很长时有读放大（自用规模可忽略）。
5. 测试缺口：`isPrivateTarget` 域名解析拦截、continue/压缩组合的端到端；trace 清理策略
   （`dsh prune`：按期清历史 + 按 manifest 清产物）刻意未做——开发期由 `dsh trace remove`
   / `dsh cache clear` 手动治理，批量策略等真实膨胀压力出现再设计。
6. ModelScope 端点与 readability 提取质量未实测（需真实凭据/网页）。
7. web-render 每次调用冷启 Chromium（约 1 秒开销，换取实例无状态/无僵尸进程）；不做反爬对抗
   （指纹轮换/代理池/验证码）；登录态靠用户自备 cookies.txt，不代管凭据。

## 8. 配置的两层分工

| 层 | 定位 | 放什么 |
|---|---|---|
| `config.json` | 服务与全局环境，**字段全必填**（crawl/cache/trace 块可省略） | `llmProviders[]`（可带 supportsVision）、`defaults`（maxTurns/temperature/topP/maxTokens/toolFreshTurns）、`search`（apiKey）、`crawl`（robots 开关 + 可选 cookiesPath）、`trace`（autoTitle）、`cache`（开关/TTL/上限/目录）、`profile`、`traceDir` |
| `profiles/` | 角色与行为 | `systemPrompt`、`tools` + 可选覆盖项（maxTurns/temperature/topP/maxTokens/toolFreshTurns）+ `context`（压缩） |

覆盖优先级：**命令行 > profile > config**。config.json 与 profiles 均可用 JSONC（`//` 注释）。
无 `--config` 时读工作目录 `config.json`，缺失即报错要求新建。`baseUrl`/`model` 无出厂默认、
由 config 写全、经工厂传入 provider。

## 9. Trace / Session / todo 的三层

- **Trace = 真历史**：只追加、程序运行不删改、不落摘要；可查、可离线回放、可 continue。
  用户显式发起的维护命令（`dsh trace remove`）不算违反只追加纪律——那是人类对历史的操作，
  不是程序对历史的改写；remove 连带删 todo 侧车，**不碰 output/ 产物**（历史与答案生命周期不同）。
- **Session = 窗口**：可压缩（摘要 + 最近 `keepRecent` 条）；continue 时由 `replayHistory` 从 trace 重建（meta 事件不进窗口）。
- **todo 清单**：`traces/todo/<id>.todo.json`，每次 run 结束覆盖写，continue 恢复用（目录名与
  会话文件 `traces/<id>.jsonl` 刻意区分，免"session 目录里没有 session"之惑）。
- 三者关系：Trace 是唯一真源（可重建窗口）；Session 是内存投影；todo 是独立状态清单，单独落盘。
- **响应缓存治理**：`dsh cache stat/clear` 查看与清空（只删缓存目录内 *.json；需 config 定位目录）。

## 10. schema 全景

| Schema | 位置 | 描述 | 谁校验 |
|---|---|---|---|
| 用户配置 | `config/schema.ts` | config.json 形状（含 crawl/cache 块的字段校验；核心必填） | loader 读文件后 `safeParse` |
| profile 文档 | `preset/schema.ts` | profiles/*.json 形状 | load 读文件后 `safeParse` |
| 模型响应 / 流式响应 | `llm/openai-compatible.ts` | HTTP 响应 / SSE 每行 | `chat` / `chatStream` |
| 工具参数 | 各工具文件 + `tools/support/path-safety.ts`（校验统一入口 `tools/support/tool-args.ts`） | 调用入参形状 | 工具 `execute` |

`zod-to-schema` 从 Zod 派生发给模型的 JSON Schema，保证「声明」与「校验」同源。

## 11. 外置插件扩展点（暂不实现）

- 一个插件 = 一个导出 `ToolPlugin` 的模块；加载入口预留在 `preset/`。
- 新增工具实现 `Tool` 接口，经 `ToolRegistry.register` 挂载；注销器保证 mount/unmount 对称。

## 12. 注释规范

1. 讲「为什么 / 解决什么问题」，不复述代码。
2. 术语首次出现给大白话。
3. 用词正式准确，不生造。
4. 每个 import / 调用先一句话定位。
5. 图/表优先于长段落。
6. 代码紧凑：内容不多就写一行。
