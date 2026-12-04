# config/ —— 配置与校验

| 文件 | 职责 |
|---|---|
| `schema.ts` | config.json 的 Zod schema（**核心字段必填**；crawl/cache 块可省略） |
| `loader.ts` | loadConfig：读 JSONC → ResolvedConfig；命令行覆盖 |

内容（核心字段必填；业务参数默认值只在本文件与 config.json，代码不另设）：
- `llmProviders[]`：type / baseUrl / model / apiKey（baseUrl、model 必填，无出厂默认）；
  supportsVision（可选，缺省 false）标记该模型能否看图，文本模型收到图片会降级为占位文字。
- `defaults`：maxTurns / temperature / topP / maxTokens。
- `search`：apiKey（必填；检索后端固定 Tavily，需 API Key）。
- `crawl`（可省略）：robots（respect/ignore，web-fetch/web-render 是否遵守站点声明）；
  cookiesPath（可选，Netscape cookies.txt 相对路径，web-render 登录态默认注入）。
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

易错点：用 `||` 代替 `??`；在代码里重设默认值（应属 config.json）。
