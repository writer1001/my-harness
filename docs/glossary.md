# 术语表（glossary）

按类别收录本项目用到的技术概念。每条只解释「它是什么」，不展开「怎么用」。

## 一、TypeScript 语言

- **静态类型**：类型在编译期确定并检查，与「运行期才确定类型」的动态类型相对。
- **类型标注（type annotation）**：显式写出类型，如 `let n: number = 1;`。
- **类型推断（type inference）**：不写标注时由编译器从初始值推出类型。
- **类型擦除（type erasure）**：TS 编译后类型信息消失，产物是纯 JS。
- **字面量类型（literal type）**：把某个具体值当类型，如 `'system'`、`1`。
- **联合类型（union）**：`A | B` 表示「要么 A 要么 B」。
- **可辨识联合（discriminated union）**：每分支带共同判别字段（`type`、`ok`），据此收窄。
- **类型收窄（narrowing）**：由控制流把宽类型缩小为窄类型。
- **interface**：声明对象「形状」的命名结构。
- **type 别名**：给类型起名；可组合对象、联合、交叉等任意类型。
- **泛型（generics）**：把类型当参数，写出「对任意类型都成立」的逻辑。
- **泛型约束（constraint）**：`<T extends string>` 限定类型参数范围。
- **readonly**：只读；编译期阻止字段重赋值、数组阻止 push/pop。
- **可选属性 `?`**：`field?: T` 可缺省；读取得 `T | undefined`。
- **可选链 `?.`**：`a?.b` 当 a 为 null/undefined 时短路返回 undefined。
- **空值合并 `??`**：`a ?? b` 仅当 a 为 null/undefined 取 b；空串/0/false 不算缺失。
- **非空断言 `!`**：`a!.b` 跳过检查；本项目刻意避免，改用收窄。
- **as const**：把字面量断言为「只读且最窄」的常量类型。
- **unknown / any / never**：unknown 须先收窄；any 关闭检查；never 表示不可能出现。
- **条件展开**：`...(x !== undefined ? { x } : {})` 只在有值时才放字段，配合 exactOptionalPropertyTypes。

## 二、异步与生成器

- **Promise**：代表「未来才完成的值」，pending / resolved / rejected 三态。
- **async / await**：async 返回 Promise；await 挂起直到完成，写法像同步。
- **回调（callback）**：把函数当参数传入，供稍后调用（如 `onText`）。
- **闭包（closure）**：函数连同捕获的外层变量一起保存。
- **生成器（generator）**：`function*` + `yield`，一次吐一个值、可暂停恢复。
- **异步生成器（async generator）**：`async function*`，用 `for await ... of` 消费。
- **事件循环（event loop）**：JS 单线程调度模型；异步任务完成后回到队列执行。

## 三、工程与模块

- **ESM**：`import/export` 规范模块体系；`"type": "module"` 声明所有 `.js` 按 ESM 解释。
- **import type**：只引入类型、编译后擦除；`verbatimModuleSyntax` 强制如此。
- **strict 模式**：一组严格编译开关（noImplicitAny、noUncheckedIndexedAccess、exactOptionalPropertyTypes 等）。
- **noUncheckedIndexedAccess**：下标访问返回 `T | undefined`，强制判空。
- **exactOptionalPropertyTypes**：可选属性不得显式赋 `undefined`；用条件展开控制字段出现。
- **tsc**：TS 官方编译器；`--noEmit` 只检查不产出。
- **tsx**：直接运行 TS 源码的启动器（开发期免编译）。
- **vitest**：面向 Vite 生态的测试框架。
- **bin**：package.json 声明可执行命令，安装后才有同名 shell 命令。
- **import.meta.url**：当前模块的 file URL；常配合 `fileURLToPath` 定位自身位置（本项目据此推导项目根）。

## 四、架构设计

- **依赖倒置**：上层只依赖接口，具体实现由外部注入。
- **依赖注入**：依赖经构造函数或参数传入，而非内部 new。
- **单一事实来源**：真历史只在 Trace；Session 是窗口（内存投影），continue 时由 replayHistory 从 trace 重建。
- **事件溯源日志**：只追加、不可改的历史序列，可据此重建任意时刻状态。
- **注册即副作用 / disposer**：`register()` 是副作用入口，返回注销函数可逆撤销；mount/unmount 对称。
- **能力三元组（capability seam）**：服务定义 / 服务提供 / 消费者三个角色成组出现。
- **边界校验**：只在进程边界（模型参数、网络 JSON、配置文件）用 Zod 校验，内部信任类型。
- **wire format（线路格式）**：发往厂商 API 的字段命名（`tool_calls`、`top_p`），与领域（`toolCalls`、`topP`）不同。
- **preset / profile 术语映射**：preset 是代码层机制（`src/preset/`），profile 是数据层文件（`profiles/*.json`）。
- **fail-at-use（用到才校验）**：可选凭据延迟到「真正选用该后端」才校验，而非读取时一刀切。
- **provider 顺序尝试（failover）**：多 LLM 后端按数组顺序尝试，当前失败自动切下一个，全失败才报错
  （落地为 `LLMProviderRouter`；流式已产出增量即不切换，防重复输出）。
- **mock / replay**：脚本驱动的假后端（`ScriptedLLMProvider`）；mock 手写脚本，replay 读 trace 提取序列。
- **配置覆盖优先级**：命令行覆盖 > 配置文件（config 全必填，无代码默认值）；profile 只覆盖 defaults。
- **上下文窗口**：单次发给模型的上下文（历史/系统指令/工具声明）中「当前可见」部分，即 Session。
- **上下文压缩**：历史超阈值时把更早消息总结成摘要、改写窗口；摘要不进 Trace，continue 时由
  compact 事件重建（落地为 `compactSession` + `Session.compact`）。
- **回放（replay）**：按已记录的事件/消息按序重演流程，不依赖真实模型与网络
  （落地为 `replayHistory`：run 追加、compact 替换）。

## 五、网络与安全

- **JSON Schema**：描述 JSON 数据形状的声明式文档；本项目由 Zod 派生给模型做函数声明。
- **SSE（Server-Sent Events）**：HTTP 长连接，服务器逐条推送 `data:`，以 `[DONE]` 结束。
- **JSONL**：每行一个 JSON 对象的行式格式，适合追加与逐行读。
- **SSRF（服务端请求伪造）**：以「协议白名单 + 地址判定（`isPrivateTarget`）」限制 fetch 目标。
- **SPA（单页应用）**：服务器只回空壳 HTML、内容由浏览器执行 JS 后挂载；普通 HTTP 抓取拿不到，
  需无头浏览器渲染（落地为 `web-render` 工具）。
- **无头浏览器（headless browser）**：无可见窗口的真实浏览器内核，可编程执行 JS、等待渲染、取 DOM
  （本项目用 Playwright 驱动 Chromium；root 下需关沙箱 chromiumSandbox）。
- **DNS rebinding**：域名先解析到合法地址、请求时再解析到内网 IP 的攻击；当前只「解析后判一次」，
  不防二次解析调包（见 architecture §7 技术债）。
- **路径穿越**：用 `..` 或绝对路径越出允许目录；file 工具用 `tools/support/path-safety` 两道护栏拦截。
- **URL 规范化（normalization）**：比对/去重前把同一页的多种写法收敛为一个形式（剥 fragment、
  去 utm_ 前缀等跟踪参数、大小写归一）；尾斜杠保守不动。
- **条件请求 / 304（ETag、If-None-Match）**：带服务器指纹再请求，未变则只回一个空 304 确认头，
  正文不重传——增量重爬的标准做法（落地为 ResponseCache + web-fetch 再验证）。
- **robots.txt（Robots Exclusion，RFC 9305）**：站点声明可爬路径的文本协议；本项目由
  `tools/support/robots` 解析（UA 分组、最长前缀、Crawl-delay）并按 config `crawl.robots` 启用；
  检查面覆盖 fetch/render/site-crawl/file-download（bulk-fetch 随其继承）；拉不到时 fail-open
  （个人工具可用性优先）。
- **Netscape cookies.txt**：浏览器扩展导出的登录态通用格式（制表符 7 列，`#HttpOnly_` 为特殊
  前缀行）；web-render 经 `utils/cookies` 解析后注入 Playwright 上下文。
- **iframe 钻取**：页面主体内嵌在子框架（老派架构，如音乐榜单）时，定位宿主元素取其 contentFrame
  再取内容（web-render 的 frame_selector）。
- **AbortSignal**：取消信号；`AbortSignal.timeout(ms)` 生成超时信号传给 fetch。
- **多模态片段（image_url）**：`Message.content` 里的图片片段（已在类型层预留）；能否发给模型
  取决于 provider 的 `supportsVision`，不支持则降级为 `[图片: url]` 文字占位。
- **响应缓存 / TTL**：把文本类网络响应存盘一段时间，命中则不发请求；TTL=存活时长，过期视为未命中。
- **LRU 式淘汰**：缓存超出条目/字节上限时按“最久未写”丢弃；单条就超上限的会被自己清掉（上限硬约束）。
- **产出清单（manifest）**：只追加的账本文件，记录每个产物（URL/路径/字节/类型/作业），用来去重与盘点。
- **会话命名（session_N / autoTitle）**：新会话首轮落默认序列名（定名**落盘**为 meta 事件，
  非读取时现算——否则删除会让存量名字集体前移）；首轮后 harness 发一次小调用总结标题
  （ChatGPT 同路线：框架命名而非模型调工具，失败静默保默认名）；`trace rename` 手改名优先。
  三级覆盖链 manual > auto > session_N，实现为"最后一条 meta 生效"。
- **折叠投影（fold / stub）**：发送前把超出新鲜窗口的旧工具结果替换成占位摘要（元信息+首段
  引文+重取指引）。"新鲜"= 最近 `toolFreshTurns` 个 assistant 轮（刚回来的结果必须全——模型正等它）。
  确定性纯函数（不含时钟/随机量），跨进程重放字节一致；史实（Session/Trace）仍存全量。
  重取路径分级承诺：入本地缓存的 web 类"重发即命中"，本地文件"可重读"，shell 类"已失效"。
- **ffprobe**：ffmpeg 套件的媒体探针，输出时长/编码/分辨率等元信息（JSON），本项目用来给产物体检。
- **isTTY / ANSI**：isTTY 判断流是否连终端；ANSI 是终端控制序列（颜色、清行、光标）。

## 六、运行时与校验 API

- **Zod / safeParse**：运行时 schema 校验库；`safeParse` 返回 `{success,data}` 或 `{success,error}`，不抛错。
- **JSONC / jsonc-parser**：允许 `//` 注释与尾逗号的 JSON 方言；本项目的 config.json 与 profiles 用它解析。
- **TextDecoder**：把字节流解码为字符串（SSE 解析用）。
- **crypto.randomUUID**：生成 UUID。
- **process.stdout / process.stderr**：标准输出流 / 标准错误流。
