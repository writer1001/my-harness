# observability/ —— 离线体检

这一层从 append-only 的 trace 记录反推"钱和窗口花在哪"，是缓存遥测落地后自然长出来的那一层。
终端 `dsh trace review` 与面板时间线页共用这里的一把尺，避免同一份日志在三处出现三种算法。

| 文件 | 职责 |
|---|---|
| `context-review.ts` | 上下文构成的离线体检：算字符占比、重复占比、折叠水位、读放大 |

## 口径（有意固定，改动前先看这里）

- 一切长度都是**字符数**（`string.length`，UTF-16 码元），不是字节；远程 `image_url` 只存引用，不计。
- `chars` 覆盖 run.messages 的全部片段（含 tool_calls 参数序列化长度与内联图片的 base64），
  因为那正是发给模型的体积；`toolChars` 是其中 `role==='tool'` 的消息，占比据此算。图片是每轮
  实发的最大成本项，漏算会让体检表看不见最贵的开销。
- 重复占比只统计完全相同的 text / tool_result 内容串：同串出现 n 次，重复量记 (n-1)×长度。
  tool_calls 参数不参与（几乎不重复，且序列化开销大），故该占比偏保守。
- `folds` 是各 run 末次投影折叠的 toolCallId 数之和（水位口径），不是折叠事件总数。
- compact 的 usage 计入总用量（摘要调用也要花钱），但摘要正文不重复计入 chars——它属于重放时
  生成的窗口，不在 run.messages 里。
- `records` 是续跑时 readTraceFile 必须逐行解析的记录条数：O(n) 读放大仪表，先测再建，
  不在没有证据时引入快照层。
- `dropped` 是读取时被跳过的行数（由调用方从 reader 的计数传来，本模块不读盘）：它把"续跑后
  对话变短"从无从察觉变成可报，与 records 同属审计面，不进 chars 口径。
