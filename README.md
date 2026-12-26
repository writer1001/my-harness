# my-harness

一个 TypeScript / ESM 写的个人 Agent 框架：给它一句自然语言任务，它驱动大模型按需调用工具，
并按角色文件切换行为。本文讲怎么装、怎么跑、目录是什么意思；设计原理见 `docs/architecture.md`。

## 1. 装与跑

```sh
pnpm install
pnpm exec playwright install chromium   # 动态页渲染需要；root 下另需系统图形库
```

媒体下载还要 `yt-dlp` 与 `ffmpeg` 在 PATH 上。缺二进制时对应工具会报错并告诉你装什么，
不会静默失败。只做搜索、抓取、文件类任务的话，这些都可以不装。

在项目根新建 `config.json`，支持 `//` 注释，模板见 `config.example.json`。核心字段必须自己写全，
代码不替你猜默认值；`crawl`、`cache`、`trace` 三块可以整体省略，省略即按下面注释里写明的行为走。

```jsonc
{
  // 按数组顺序尝试的后端：前一个失败自动换下一个。type 选接口方言不选厂商：
  // openai-chat（OpenAI/DeepSeek/Qwen/vLLM/网关）、anthropic、gemini；
  // supportsTools=false 时框架用文本协议代函数调用，纯文本端点也能带工具干活
  "llmProviders": [
    {
      "type": "openai-chat",
      "baseUrl": "https://api.deepseek.com",
      "model": "deepseek-chat",
      "apiKey": "sk-你的Key",
      "supportsVision": false, // 该模型能否看图；文本模型收到图片会降级成一句文字占位
      // 可选：显式提示缓存断点（仅 anthropic 方言生效，缺省 false）。OpenAI/DeepSeek/Gemini
      // 自动缓存无需开启；Anthropic 需显式打断点才命中，开启后用播报里的"缓存命中 N%"验证收益
      // "cacheControl": true
    }
  ],

  // 可省略。按用途分流（下标指 llmProviders）：主对话、命名/压缩小调用可各指定便宜后端
  // "routing": { "task": [0, 1], "title": [0], "summarize": [0] },

  // 模型默认参数，角色文件可以覆盖；省略的字段在 src/config/schema.ts 里有唯一缺省：
  // toolFreshTurns=1（发送期只保最近一轮工具全文）、toolTimeoutMs=600000、maxParallelTools=8
  "defaults": { "maxTurns": 10, "temperature": 0.7, "topP": 1, "maxTokens": 4096 },

  // 可省略：检索后端按 order 依次兜底，缺凭据的自动跳过，末位 duckduckgo 免 Key
  "search": { "keys": { "serper": "你的SerperKey", "tavily": "你的TavilyKey" },
              "order": ["serper", "tavily", "duckduckgo"] },

  // 可省略：出站代理。Node 只在进程启动前读代理环境变量，所以下游的 fetch 靠 ./dsh（或 pnpm dsh）
  // 启动时由启动器导出；无头浏览器与 yt-dlp 不吃这套环境，装配层按同一配置项显式传参。
  // 代理软件需开“允许局域网连接”才能在 WSL 里访问（NAT 模式下地址是网关 IP，不是 WLAN IP）。
  // 日常形态把模型端点列入 NO_PROXY，代理挂了不影响对话只影响采集；评测形态把模型与工具出口
  // 分开，模型走 Runner 注入的代理，工具走这里的配置。
  // "network": { "proxy": "http://127.0.0.1:7897" },

  // 可省略。robots 是否遵守站点声明；cookiesPath 是 Netscape 格式的登录态文件；
  // session 是否维持站点浏览态（游客 cookie、来路、撞访客墙时预热入口页），缺省开
  "crawl": { "robots": "respect", "cookiesPath": "input/cookies.txt", "session": true },

  // 可省略：外部插件目录（相对项目根）。留空 = 不装载，这就是信任开关——插件代码与框架
  // 同权限（可读项目文件、发任意请求、起子进程），不沙箱。目录里每个一级子目录为一个插件。
  // 仓内 `plugins/arxiv` 提供了一个 arxiv-search；启用后配合 profiles/paper.json 做论文调研。
  // 写法与约束见 plugins/README.md。
  // "pluginDirs": ["plugins"],

  // 可省略：长期记忆。一条一文件放在这个目录里，下次运行会把标题与"何时看"作为索引
  // 追加到系统提示末尾（空目录则完全不追加）。写入入口是 memory-write 工具。
  // 目录默认进版本库，是用户自己的知识资产；不要往里写密钥。
  // "memory": { "dir": "memory", "indexMaxChars": 3000 },

  // 可省略。首轮结束后是否让框架发一次小调用给会话起标题
  "trace": { "autoTitle": true },

  // 可省略：有效期、条目上限、体积上限、存放目录，以及 AGENTS.md 通用工程德性注入开关
  "cache": { "enabled": true, "ttlHours": 6, "maxEntries": 500, "maxMb": 64, "dir": ".cache/web" },
  "agentsMd": { "enabled": true, "maxChars": 4000 },

  "profile": "spider",
  "traceDir": "traces"
}
```

## 2. 常用命令

```sh
pnpm dsh                           # 进入交互对话
pnpm dsh prompt "任务内容"          # 单次任务，答完退出
pnpm dsh continue <会话ID>          # 从历史记录恢复某会话接着聊
pnpm dsh panel                     # 本地工作面板，默认 http://127.0.0.1:10101
pnpm dsh trace                     # 列出历史会话
pnpm dsh trace <标题|ID|文件>       # 查看某个会话
pnpm dsh trace review <标题|ID|文件> # 上下文体检：token、工具结果占比、重复占比、缓存命中
pnpm dsh trace rename <目标> <新标题>  # 手改名，含空格请加引号
pnpm dsh trace remove <目标> ...    # 删记录与任务清单，不碰产物
pnpm dsh cache stat                # 缓存条目数与体积
pnpm dsh cache clear               # 清空缓存
pnpm dsh prune                     # 批量治理：按龄清超期会话，缺省预览，--apply 才删
pnpm dsh prune --orphans           # 产物账实核对：报未入账文件与幽灵账行
pnpm dsh preview                   # 离线目检输出效果，不联网不调模型
pnpm dsh --baseurl <地址> --key <凭据> prompt "<题目>"  # 评测形态（Harness Bench）：见下
pnpm dsh --help                    # 帮助
```

根目录的 `./dsh` 与 `pnpm dsh` 等价。通用选项是 `--config`、`--profile`、`--outputdir`，
面板另有 `--port`，prune 另有 `--keep-days`、`--apply`、`--orphans`，评测形态另有
`--baseurl` 与 `--key`（成对出现且只配 prompt），空格与等号两种写法都认。

各子命令是否要求配置文件：帮助、目检、`trace` 族、`prune` 不需要；`prompt`、`repl`、`continue`、
`panel`、`cache` 族需要——后者即使不跑任务，也要靠配置定位缓存目录。

### 如何用于评测（Harness Bench）

把本项目作为被测 Agent 提交给平台：`harness-bench run --data-id final2024-bench@v1 -- ./dsh`。
Runner 会在每题的独立临时目录里执行 `dsh --baseurl … --key … prompt "<题目>"`；本仓的
`src/bench/` 就是为这条命令准备的第三个外壳：无人值守跑完一题，先落盘 `hb-trace.jsonl` 与
产物，再在 stdout 打印 `<hb_result>` 包裹的结果 JSON。要点与旋钮（预算、模型名、角色）见
`src/bench/README.md`；提交前先跑 `pnpm test test/bench/bench-e2e.test.ts`（内建 mock 网关，
零真实凭据）验证契约形状与"工作目录之外零污染"。

## 3. 一次任务经过哪些模块

命令行先被解析成一个带判别的联合，决定派发去向；配置随后读入并校验形状，命令行选项在这一层覆盖
文件值。装配把能力拼成可运行的循环：注册工具、按角色文件挑选这次可用的工具与说话方式、按配置的
后端顺序排队、开一个窗口放入系统提示。执行阶段依次做默认命名、窗口压缩、循环、落账、自动命名。
答案写标准输出，其余诊断写标准错误，所以 `> report.md` 拿到的就是干净的正文。

交互模式复用同一套装配，只是改成流式交付；`continue` 读整份历史重放出窗口，再新建会话恢复。

会话名有三个来源，优先级是手工名、AI 名、默认序列名。默认名在首轮就写盘，不是读取时临时算的，
否则删掉几个会话会让存量名字整体前移。按名定位时依次尝试完整路径、会话 ID、标题精确匹配，
标题有多个命中就拒绝并列出候选。

## 4. 模块依赖

```
main.ts                         瘦入口：解析 → 配置 → 派发
 ├─ app/runtime.ts             装配 + 一轮任务的记账
 │    ├─► cli/                 解析 / 帮助 / 欢迎框 / 交互 / 子命令 / 过程播报
 │    ├─► config/              形状定义 + 加载
 │    ├─► preset/              注册表 + 插件 + 角色装载
 │    ├─► core/agent-loop/     编排 + 压缩 + 发送期投影
 │    │    └─► implementations/session/   窗口与消息工厂
 │    └─► trace/               历史写入与读取
 │         └─► observability/  离线上下文体检（cli 与面板共用的指标口径）
 ├─ panel/                     工作面板，main 直接派发
 ├─ implementations/           窗口 / 模型后端 / 工具 / 缓存
 └─ types/                     全部契约
```

工具按能力域分子目录，横切护栏集中在 `support`。产物落点由一处布局规则决定，写文件的工具都走它。
更细的方向约束由 `test/misc/architecture.test.ts` 守住。

## 5. 目录与文件

| 项 | 作用 |
|---|---|
| `dsh` | 脚本入口，用项目内的运行器直跑源码，无需先构建 |
| `config.json` | 全局配置；模板是 `config.example.json`，本文件不入版本库 |
| `profiles/` | 角色文件：系统提示、允许的工具、参数覆盖、压缩策略 |
| `traces/` | 对话历史，一行一个事件；会话标题、轮次、消息增量、折叠水位都在里面 |
| `traces/todo/` | 任务清单侧车，与同名会话文件配对；清单为空时不落盘 |
| `output/` | 产物目录，零散按类型归档、批量按作业归档，另有账本 `manifest.jsonl` |
| `input/` | 你自己放进去的素材，工具只读 |
| `.cache/` | 网络响应缓存，命中不发请求，可随时清空 |
| `test/` | 随仓库提交的测试；`pnpm test` 跑全部 |
| `docs/` | 架构说明、术语表、实测记录 |

## 6. 模块速查

| 模块 | 一句话 |
|---|---|
| types | 契约定义，无逻辑 |
| utils | 纯函数与唯一的输出闸门 |
| app | 装配、命名、一轮记账 |
| session | 上下文窗口 |
| agent-loop | 循环编排、压缩、投影 |
| llm | 厂商报文翻译、多后端排队 |
| tools | 具体动作与横切护栏 |
| cache | 磁盘响应缓存 |
| preset | 注册表与角色装载 |
| config | 配置形状与加载 |
| cli | 命令解析与终端呈现 |
| panel | 本地网页工作面板 |
| bench | 评测外壳：无人值守一题一进程，按平台契约交卷 |
| trace | 历史落盘、查阅、重放 |
| observability | 从 trace 记录离线算上下文指标，终端与面板共用一把尺 |

## 7. 质量命令

```sh
pnpm typecheck     # 只检查 src
pnpm typecheck:all # src 与 test 同受严格类型门禁
pnpm test          # 跑全部测试

# bench 出口真验（真转发代理 + 真子进程，依赖回环网络，主套件默认跳过）：
HB_EGRESS=1 pnpm vitest run test/bench/bench-egress.test.ts
```
