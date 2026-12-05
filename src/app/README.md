# app/ —— 装配、命名与执行记账

| 文件 | 职责 |
|---|---|
| `runtime.ts` | buildRuntime（registry→preset→llm→session→AgentLoop→recorder 的组装，含 continue 的 trace 重放恢复）；runAndRecord（默认名 → 压缩 → run/runStream → 落 trace（含 folded 水位）→ 同步 todo → 自动命名） |
| `title.ts` | 会话标题：suggestTitle（首轮后 harness 驱动的小调用，非模型工具）+ cleanTitle（空白/引号/控制字符清洗，rename 与 auto 共用） |

要点：
- main.ts 只做"解析→配置→装配→派发"；装配细节与一轮任务的记账在此。
- 命名链：新会话首轮先落默认名 `session_N`（nextDefaultTitle 扫描既有 meta 分配，
  定名落盘不现算），成功后按 config `trace.autoTitle` 发一次命名调用；任何失败
  静默保默认名（命名是装饰，不是主流程，同 manifest 容错取向）。
- 折叠投影参数（toolFreshTurns）在 buildRuntime 传入 AgentLoop（config.defaults 经 profile 覆盖）；
  投影本体在 core/agent-loop/fold，本层只接线与落水位。
- runtime 标志：`newSession`（非 continue 恢复）与首轮判定（startSize<=1）共同限定
  meta 只在真正的第一个 run 前写入；autoTitle 走 runtime.llm（路由会选到可用后端）。
- 呈现仍归 cli：runtime 通过 TurnViewer 的 note/onEvent 汇报过程，不直接写流。
- 依赖方向：app 是最高层的编排者，可引用一切；任何模块不得反向引用 app。

易错点：把 stdout/stderr 写回这里（只准经 logger）；跳过 runAndRecord 直接 agent.run
导致 trace 缺账；给模型加"命名工具"（命名归 harness，不归模型）。
