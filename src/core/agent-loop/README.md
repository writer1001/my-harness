# agent-loop/ —— 思考—行动—观察的编排

编排层：只知道「一轮怎么转」，模型与工具都是注入接口。压缩不在此层。

| 文件 | 职责 |
|---|---|
| `agent-loop.ts` | AgentLoop.run（阻塞）/ runStream（流式） |
| `fold.ts` | projectForModel：发送期折叠投影（旧工具结果→stub，确定性纯函数） |
| `messages.ts` | 纯函数：循环事件投影成 Message |
| `compact.ts` | compactSession：独立压缩函数 |
| `index.ts` | 对外出口 |

要点：
- `AgentLoopOptions.maxTurns` 必填（由装配层从 config.defaults 传入，无默认常量）。
- 过程事件：`run/runStream` 可选传 `onEvent: (AgentEvent)=>void`（llm-done / tool-start / tool-result），
  只发事实（轮次/耗时/token/参数/体量），渲染归 cli/turn-view；本层不写任何流。
- run/runStream 都累计 `usage`（多轮相加）与 `toolCallsCount`（每次执行 +1）。
- 工具失败（未知/失败/抛异常）都编码成 tool 消息回喂；失败文案附「改用其他方法」提示；
  同时以 tool-result 事件（ok=false + error）播报给呈现层。
- `compactSession(session, llm, config)` 返回 `{ changed, usage, error? }`；摘要用量由调用方并入本轮，
  失败原因仅交调用方播报（压缩在循环外）。
- 折叠投影（`freshTurns`，<=0 关闭）：每次发送前把超过新鲜窗口的工具结果换成 stub
  （元信息+首段引文+按来源分级的重取指引）。三条纪律：**只作用于发送**（Session/Trace
  仍存全量）、**确定性**（stub 是原消息的纯函数，跨进程重放字节一致，前缀缓存只在
  新鲜窗口边界处分叉）、**只动 tool_result 正文**（role/toolCallId 保留，wire 合法）。
  末次发送的折叠 id 随 AgentRunResult.folded 上报（调用方落 trace 作"模型所见"水位）。
  compact 管"轮间语义压缩"，fold 管"轮内体量纪律"，两者正交。

易错点：工具失败不「回喂」；把压缩塞进 AgentLoop；把折叠写回 Session（污染史实）；
折叠用时钟/随机量破坏确定性。
