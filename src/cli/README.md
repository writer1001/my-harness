# cli/ —— 命令行解析与终端呈现

| 文件 | 职责 |
|---|---|
| `parse-args.ts` | argv → `CliParseResult`（可辨识联合，6 分支） |
| `help.ts` | `dsh --help` 四分区渲染 |
| `banner.ts` | 交互欢迎框（左裸 logo、右信息框） |
| `turn-view.ts` | 运行过程播报（stderr）：消费 AgentEvent 渲染轮次/工具/用量行；只靠缩进与颜色分结构（终端宽度可变，不加框线字符）；preBreak 钩子协调两流交织 |
| `repl.ts` | 两种运行形态（`dsh prompt` 一次性 / `dsh` 交互循环）的呈现编排：流式 Markdown 渲染、spinner、会话命令（/help /exit） |
| `trace.ts` | `dsh trace` 子命令 |

要点：
- `CliParseResult` 六分支：help / repl / prompt / trace / continue / error。
- 选项：`--config` / `--profile` / `--outputdir`（空格与等号两种写法）。
- 播报行格式：`▸ 轮 n ↑prompt ↓completion 耗时 工具调用数/最终回答`，工具缩进行
  `工具名 参数摘要 耗时 ✓/✗ 体量`；参数摘要按工具名取最能说明意图的字段
  （搜索词/域名/文件名），长值截断；收尾一行 `✓ 完成 N 轮 · M 次工具 · 用时 · 总 token`。
- `dsh trace`：list 列表格（标题/会话ID/对话数/时间），show 按标题或 ID 定位；
  `formatRecords` 展示运行时间、用户输入、最终回复、工具调用次数、用量（带单位）。

易错点：收窄前访问分支字段；列宽按带 ANSI 的串算。
