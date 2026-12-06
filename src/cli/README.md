# cli/ —— 命令行解析与终端呈现

| 文件 | 职责 |
|---|---|
| `parse-args.ts` | argv → `CliParseResult`（可辨识联合，6 分支） |
| `help.ts` | `dsh --help` 四分区渲染 |
| `banner.ts` | 交互欢迎框（左裸 logo、右信息框） |
| `turn-view.ts` | 运行过程播报（stderr）：消费 AgentEvent 渲染轮次/工具/用量行；只靠缩进与颜色分结构（终端宽度可变，不加框线字符）；preBreak 钩子协调两流交织 |
| `repl.ts` | 两种运行形态（`dsh prompt` 一次性 / `dsh` 交互循环）的呈现编排：流式 Markdown 渲染、spinner、会话命令（/help /exit） |
| `trace.ts` | `dsh trace` 子命令：list / show / rename / remove；统一经 resolveTraceTarget 定位（路径>ID>标题，歧义拒绝）；rename 追加 manual meta；show 的回复正文经 renderMarkdown（与实时同貌） |
| `cache.ts` | `dsh cache stat/clear`：响应缓存查看与清理（需 config：目录由其定；只删 *.json） |
| `answer.ts` | stdout 正文流式渲染装配（agent> 前缀 + 切块 + ensureBreak）；repl 与 preview 共用，"实时效果"的唯一定义处 |
| `preview.ts` | `dsh preview [block]`：输出效果离线目检（合成事件/正文喂同一套组件，零网络零模型；非 TTY 自动降级，不进断言集） |

要点：
- `CliParseResult` 十类分支：help / repl / prompt / trace(list/show/rename/remove) / cache(stat/clear) / preview(stream/block) / panel / continue / error。
  trace 的 rename/remove 为保留词（标题恰为它们时用 ID/路径定位，开发期取舍换无歧义解析）。
- 选项：`--config` / `--profile` / `--outputdir` / `--port`（空格与等号两种写法；port 需 1-65535）。
- 播报行格式：`▸ 轮 n ↑prompt ↓completion 耗时 工具调用数/最终回答`，工具缩进行
  `工具名 参数摘要 耗时 ✓/✗ 体量`；参数摘要按工具名取最能说明意图的字段
  （搜索词/域名/文件名），长值截断；收尾一行 `✓ 完成 N 轮 · M 次工具 · 用时 · 总 token`。
- `dsh trace`：list 列表格（标题/会话ID/对话数/时间，标题取最后一条 meta）；show/rename/remove
  共用定位纪律：文件路径 > 会话 ID > 标题（同名歧义拒绝并列候选 ID）；remove 免确认直删，
  连带 todo 侧车不碰 output/ 产物；多目标空格分隔，任一未命中退出码 1。
- `dsh cache`：stat 报条目数/体积/目录（enabled=false 标注）；clear 只删目录内 *.json。

易错点：收窄前访问分支字段；列宽按带 ANSI 的串算。
