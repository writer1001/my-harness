# app/ —— 装配与执行记账

| 文件 | 职责 |
|---|---|
| `runtime.ts` | buildRuntime（registry→preset→llm→session→AgentLoop→recorder 的组装，含 continue 的 trace 重放恢复）；runAndRecord（压缩 → run/runStream → 落 trace → 同步 todo 的固定序列） |

要点：
- main.ts 只做"解析→配置→装配→派发"；装配细节与一轮任务的记账在此。
- 呈现仍归 cli：runtime 通过 TurnViewer 的 note/onEvent 汇报过程，不直接写流。
- 依赖方向：app 是最高层的编排者，可引用一切；任何模块不得反向引用 app。

易错点：把 stdout/stderr 写回这里（只准经 logger）；跳过 runAndRecord 直接 agent.run
导致 trace 缺账。
