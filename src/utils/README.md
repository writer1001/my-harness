# utils/ —— 纯函数与进程输出门

叶子模块：纯函数 + 全项目唯一 stdout/stderr 出口。

| 文件 | 性质 | 职责 |
|---|---|---|
| `logger.ts` | 输出门（I/O 副作用） | stdout/stderr 出口 + 基础样式 + 真彩调色板（COLORTERM 探测，非真彩回退基础 8 色）+ spinner |
| `display.ts` | 纯函数 | 可视列宽（中英文对齐） |
| `zod-to-schema.ts` | 纯函数 | Zod → JSON Schema |
| `truncate.ts` | 纯函数 | truncateText（回喂模型的截断标注统一口径） |
| `format.ts` | 纯函数 | formatBytes（字节体量统一口径） |
| `jsonc.ts` | 纯函数 | parseJsonc（配置文件允许注释） |
| `project-root.ts` | 纯函数 | projectRoot（import.meta.url 推导） |
| `arguments.ts` | 纯函数 | parseToolArguments（模型参数串 → 对象） |
| `usage.ts` | 纯函数 | addUsage / mergeUsage（token 用量累积） |
| `cookies.ts` | 纯函数 | parseNetscapeCookies（登录态文件解析） |
| `markdown.ts` | 呈现 | renderMarkdown / MarkdownStreamRenderer（终端 Markdown 渲染） |

要点：
- 输出纪律：正文走 stdout、诊断走 stderr，且只经 logger。
- 配色规范：调色板只是能力，语义分配（teal=结构锚点、slate=注脚、amber=进行中、rose=失败、
  orchid=元信息、sky=中性计数；每行 ≤3 色、正文不上色）定义在 cli/turn-view.ts 头注释，
  markdown/preview/trace/cache 各呈现面遵守；代码高亮例外（内容级语义，用默认主题）。
- 调色板（teal/salmon/amber 等 12 色）定义在 logger 单一来源：stdoutStyle/stderrStyle 各按自己流的
  TTY 态实例化；真彩门另看 COLORTERM，不支持回退基础色——宁可土也不吐乱码；非 TTY 一律恒等。
- 领域性护栏不住这里：SSRF 判定（private-ip）、HTML 正文清洗（html-cleaner）已随工具
  入 `implementations/tools/support|web`——它们是抓取域的实现细节，非通用纯函数。
- `projectRoot`：由源码位置推导（src/utils → src → 根），不依赖 cwd/环境变量。
- Markdown 渲染只在正文写 stdout 且 stdout 连终端时发生；重定向时原样透传；渲染失败降级原样并告警一次。

易错点：logger 之外直接 console.log；列宽按带 ANSI 的串算。
