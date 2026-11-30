# tools/ —— 工具实现与能力三元组

所有工具实现 `Tool`：自描述 + 执行；执行第一步 Zod 自校验（参数不可信）。

| 文件/目录 | 工具 | 说明 |
|---|---|---|
| `fetch-tool.ts` | web-fetch | 抓网页/API，SSRF + readability 正文提取 |
| `search/` | web-search | DuckDuckGo / Tavily（能力三元组） |
| `file-write-tool.ts` | file-write | 写项目内文件 |
| `file-read-tool.ts` | file-read | 读项目内文件 |
| `input-read-tool.ts` | input-read | 读 input/（用户素材） |
| `shell/` | shell | 执行命令（executor 三件套） |
| `list-dir-tool.ts` | list-dir | 列目录 |
| `search-file-tool.ts` | search-file | 按名搜文件（跳过 node_modules 等） |
| `todo-write-tool.ts` | todo-write | 任务清单（TodoStore/isTodoStore；落 traces/session 的 todo 文件） |
| `path-safety.ts` | — | 文件/目录/搜索/shell 共用的两道路径护栏 |
| `index.ts` | — | 对外出口 |

要点：
- 能力三元组（search、shell、llm）：定义/提供/消费分离，换后端不改工具。
- 路径安全：`safeRelativeFilename`（四道 refine）+ `resolveWithin`（二次核对），越界返回 undefined。
- SSRF：协议白名单 + `isPrivateTarget`（字面量 + DNS 解析后判定）。
- 工具根目录统一 `projectRoot()`（shell 的 cwd、file/list-dir/search-file 的 root）。

易错点：路径只信 Zod、省二次核对；provider 里做模型排版；构造缓存 AbortSignal。
