# trace/ —— 真历史落盘、重放与恢复

| 文件 | 职责 |
|---|---|
| `recorder.ts` | TraceRecorder：recordRun / recordCompaction / writeTodos |
| `reader.ts` | list / readTraceFile / replayHistory / lastRunProfile / extractAssistantTurns / readTodos |
| `index.ts` | 对外出口 |

要点：
- Trace（真历史）：`traces/<id>.jsonl`，每次 run/compact 一行（v2 含 profileName/usage/toolCallsCount；
  compact 行也记摘要调用的 usage）；只追加、永不改、不落摘要。
- todo 清单：`traces/session/<id>.todo.json`，每次 run 结束覆盖写，continue 恢复用。
- 重放：`replayHistory(records)` 按序重演整份日志 —— run 追加消息、compact 用摘要替换更早消息 ——
  得到最新窗口（含摘要、不含原始 system），不依赖快照。
- continue：`readTraceFile` → `replayHistory` 重建窗口；`lastRunProfile` 恢复原角色。

易错点：run 事件写整段历史而非本轮增量；把 compact 当普通 run 追加（应替换旧消息）；
读取时把 recordRun 失败向上抛（落盘失败只应 diag，不阻断主流程）。