# session/ —— 对话历史窗口

Session 是发给模型的**上下文窗口**，不是真历史（真历史在 Trace）。

| 文件 | 职责 |
|---|---|
| `message-factory.ts` | createMessage / createSystemMessage：规范化唯一入口 |
| `session.ts` | Session：追加、快照、压缩 |
| `index.ts` | 对外出口 |

要点：
- `append`：过程内唯一写入口；护栏——tool 消息必须带 `toolCallId`。
- `getHistory`：数组浅拷贝快照；`size`：消息条数。
- `compact(summary, keepRecent)`：过程外压缩——保留最近 N 条，更早换一条 system 摘要
  （摘要带 `metadata.kind='summary'`，借此与原始 system 区分；摘要不落 Trace，continue 时由 replayHistory 重建）。

易错点：直接 push 内部数组；用 compact 做过程内删除。
