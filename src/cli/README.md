# cli/ —— 命令行解析与终端呈现

| 文件 | 职责 |
|---|---|
| `parse-args.ts` | argv → `CliParseResult`（可辨识联合，6 分支） |
| `help.ts` | `dsh --help` 四分区渲染 |
| `banner.ts` | 交互欢迎框（左裸 logo、右信息框） |
| `trace.ts` | `dsh trace` 子命令 |

要点：
- `CliParseResult` 六分支：help / repl / prompt / trace / continue / error。
- 选项：`--config` / `--profile` / `--outputdir`（空格与等号两种写法）。
- `dsh trace`：list 列表格（标题/会话ID/对话数/时间），show 按标题或 ID 定位；
  `formatRecords` 展示运行时间、用户输入、最终回复、工具调用次数、用量（带单位）。

易错点：收窄前访问分支字段；列宽按带 ANSI 的串算。
