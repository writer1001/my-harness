# agent-loop/ —— 思考—行动—观察的编排

编排层：只知道「一轮怎么转」，模型与工具都是注入接口。压缩不在此层。

| 文件 | 职责 |
|---|---|
| `agent-loop.ts` | AgentLoop.run（阻塞）/ runStream（流式） |
| `messages.ts` | 纯函数：循环事件投影成 Message |
| `compact.ts` | compactSession：独立压缩函数 |
| `index.ts` | 对外出口 |

要点：
- `AgentLoopOptions.maxTurns` 必填（由装配层从 config.defaults 传入，无默认常量）。
- run/runStream 都累计 `usage`（多轮相加）与 `toolCallsCount`（每次执行 +1）。
- 工具失败（未知/失败/抛异常）都编码成 tool 消息回喂；失败文案附「改用其他方法」提示。
- `compactSession(session, llm, config)` 返回 `{ changed, usage }`；摘要用量由调用方并入本轮。

易错点：工具失败不「回喂」；把压缩塞进 AgentLoop。
