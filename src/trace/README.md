# trace/ —— 落盘、查阅、重放与恢复

| 文件 | 职责 |
|---|---|
| `recorder.ts` | TraceRecorder：追加 meta/run/compact 事件；nextDefaultTitle（session_N 分配）；removeTrace（删 trace + todo 侧车）；writeTodos |
| `reader.ts` | readTraceFile（type 判别收窄，坏行跳过，无版本兼容）、listTraces（标题取最后一条 meta）、resolveTraceTarget（路径>ID>标题，歧义拒绝）、replayHistory、lastRunProfile、readTodos |
| `index.ts` | 对外出口 |
要点：
- 三类事件：`meta`（会话标题声明；读取方取**最后一条**，覆盖链 default→auto→manual）、
  `run`（一轮问答的消息增量 + 统计 + `folded` 折叠水位——末次发送被折的 toolCallId，
  "模型所见"的审计记录；投影本身是确定性重算，不靠它恢复）、`compact`（压缩摘要 + keepRecent）。
- 侧车目录 `traces/todo/<id>.todo.json`——命名区别意与会话文件 `traces/<id>.jsonl` 混淆。
  不变式：**文件存在 ⇔ 清单非空**（空清单不落盘、曾有后清空则删文件；无任务就没有侧车）。
- 只追加纪律：改名=追加 meta，永不改写既有行。程序运行不删文件；
  `dsh trace remove` 是用户显式维护（连带删 traces/todo/<id>.todo.json），
  **不碰 output/ 产物**——账本与答案的生命周期不同。
- `dsh trace <目标>` 的回复正文经 renderMarkdown（非 TTY 自动透传原始 Markdown），
  与实时对话同一张面孔；"用户"行不渲染（提问里的 # 不是排版意图）。
- `replayHistory`：run 追加、compact 替换、meta 跳过——命名不影响窗口。
- 定位规则 `resolveTraceTarget`：`.jsonl` 路径 > 会话 ID（文件存在即算）> 标题精确匹配；
  标题多命中返回 ambiguous（候选 ID 由调用方报告），不静默取第一个。
- 无向后兼容（开发期决议）：不认 v1/v2 旧格式；缺 type 或字段不全的行直接丢弃。
- 写入失败降级为 diag（trace 是记账，不打断对话）。

易错点：读取时现算显示名（删除会让名字漂移，定名必须落盘）；把 meta 当消息参与重放；
rename/remove 遇歧义静默取第一个；remove 顺手删产物目录。
