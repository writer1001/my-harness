# config/ —— 配置与校验

| 文件 | 职责 |
|---|---|
| `schema.ts` | config.json 的 Zod schema（**字段全必填**） |
| `loader.ts` | loadConfig：读 JSONC → ResolvedConfig；命令行覆盖 |

内容（config.json 全必填，无代码默认值）：
- `llmProviders[]`：type / baseUrl / model / apiKey（baseUrl、model 必填，无出厂默认）。
- `defaults`：maxTurns / temperature / topP / maxTokens。
- `search`：provider（duckduckgo/tavily）+ apiKeys（apiKey 缺省归空串）。
- `profile`：默认 profile 名；`traceDir`：trace 目录。

回退与覆盖：
- 读取：`--config` 指定 → 工作目录 config.json（缺失报错要求新建）。
- 覆盖：命令行 `--profile` / `--outputdir` > 配置文件。
- 解析：JSONC（支持注释），Zod 校验形状；失败 fail-loud。

易错点：用 `||` 代替 `??`；在代码里重设默认值（应属 config.json）。
