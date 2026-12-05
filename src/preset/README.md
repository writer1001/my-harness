# preset/ —— 插件化与组合解析

| 文件 | 职责 |
|---|---|
| `registry.ts` | ToolRegistry<TCtx>：注册 / 解析（注册即副作用，返回注销器） |
| `plugin.ts` | ToolPlugin<TCtx>：插件契约（mount → Disposer） |
| `builtin-plugins.ts` | 内置插件 web、files、code |
| `schema.ts` | profile 文档 Zod schema |
| `load.ts` | loadPreset：读文件 + 校验 + 解析工具 |
| `index.ts` | 对外出口 |

要点：
- 术语：preset 是代码层机制；profile 是数据层文件（`profiles/*.json`）。
- 内置插件：web（fetch+render+search+crawl）、files（write+read+download+media+file-info+input-read）、code（shell+list-dir+search-file+todo-write）。
- profile 字段：`systemPrompt`、`tools` + 可选覆盖项（maxTurns/temperature/topP/maxTokens/toolFreshTurns）+ `context`（压缩）。
- `loadPreset`：名称白名单 → 读 `profiles/<name>.json`（JSONC）→ 工具名解析成实例 → 解析 context。

易错点：注册后不处理注销器；改工具不同步 profile 的 tools 名单。
