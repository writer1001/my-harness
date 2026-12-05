# config/ —— 配置与校验

| 文件 | 职责 |
|---|---|
| `schema.ts` | config.json 的 Zod schema（**核心字段必填**；crawl/cache 块可省略） |
| `loader.ts` | loadConfig：读 JSONC → ResolvedConfig；命令行覆盖 |

内容（核心字段必填；业务参数默认值只在本文件与 config.json，代码不另设）：
- `llmProviders[]`：type / baseUrl / model / apiKey（baseUrl、model 必填，无出厂默认）；
  supportsVision（可选，缺省 false）标记该模型能否看图，文本模型收到图片会降级为占位文字。
- `defaults`：maxTurns / temperature / topP / maxTokens / toolFreshTurns（折叠投影：发送时保留
  全文的最近工具轮数，缺省 1，0=关；旧工具结果折叠为 stub，史实仍存全量）。
- `search`：apiKey（必填；检索后端固定 Tavily，需 API Key）。
- `crawl`（可省略）：robots（respect/ignore，web-fetch/web-render 是否遵守站点声明）；
  cookiesPath（可选，Netscape cookies.txt 相对路径，web-render 登录态默认注入）。
- `trace`（可省略=开启）：autoTitle——新会话首轮后由 harness 发小调用自动改标题；
  关闭则保留默认序列名 session_N（名字本身落在 trace 的 meta 事件，不在本文件）。
- `cache`（可省略=开启）：enabled / ttlHours / maxEntries / maxMb / dir；loader 将其解析为
  绝对目录与毫秒/字节单位（`ResolvedConfig.cache`，形状即 `types/cache.ts` 的 `CacheConfig`），
  工具侧 `ResponseCache.fromConfig` 取用。
- 词汇归属：`crawl.robots` 取值（`RobotsPolicyMode`）与 `CacheConfig` 是类型契约（`types/`），
  本模块只定义用户文件的校验 schema——config 与 tools 各自向下引用 types，不再互引。
- `profile`：默认 profile 名；`traceDir`：trace 目录。

回退与覆盖：
- 读取：`--config` 指定 → 工作目录 config.json（缺失报错要求新建）。
- 覆盖：命令行 `--profile` / `--outputdir` > 配置文件。
- 解析：JSONC（支持注释），Zod 校验形状；失败 fail-loud。
- 例外：`dsh cache` 族虽不跑任务也**要求配置**（缓存目录由 cache 块定）；
  `dsh trace` 族纯文件操作不读 config。

易错点：用 `||` 代替 `??`；在代码里重设默认值（应属 config.json）。
