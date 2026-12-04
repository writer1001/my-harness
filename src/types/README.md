# types/ —— 类型契约层

纯类型层：只定义「数据/接口长什么样」，不含运行时逻辑。

| 文件 | 定义 |
|---|---|
| `message.ts` | 消息与内容片段全部类型 |
| `tool.ts` | 工具契约、工具上下文、工具结果、JSON Schema |
| `llm.ts` | 模型 Provider 契约、聊天选项/响应、流式碎片 |
| `context.ts` | 上下文压缩配置 `ContextConfig` |
| `crawl.ts` | 爬取礼貌策略取值 `RobotsPolicyMode`（respect/ignore） |
| `cache.ts` | 已解析响应缓存形状 `CacheConfig` |
| `index.ts` | 统一出口 |

要点：
- `Message.content` 恒为 `readonly MessagePart[]`；tool 消息必须带 `toolCallId` 回链。
- `Tool` = 自描述（name/description/parameters）+ 执行；`parameters` 由 Zod 派生。
- `ToolResult<T>` 是可辨识联合：`{ok:true,data}` | `{ok:false,error}`。
- `LLMProvider` 两方法 `chat`/`chatStream`；`StreamChunk` 四碎片。
- `ContextConfig`：enabled / maxMessages / keepRecent / summarizePrompt?（压缩用）。
- `RobotsPolicyMode` / `CacheConfig` 住在契约层：config 的校验 schema 与工具选项都向下
  引用它们，装配层与实现层不再互引（依赖方向修正）。

易错点：忘记 `content` 恒为数组；tool 消息漏 `toolCallId`；拼接 flow 忽略 index。
