# utils/ —— 纯函数与进程输出门

叶子模块：纯函数 + 全项目唯一 stdout/stderr 出口。

| 文件 | 性质 | 职责 |
|---|---|---|
| `logger.ts` | 输出门（I/O 副作用） | stdout/stderr 出口 + 样式 + spinner |
| `display.ts` | 纯函数 | 可视列宽（中英文对齐） |
| `zod-to-schema.ts` | 纯函数 | Zod → JSON Schema |
| `html-cleaner.ts` | 纯函数 | HTML → 纯文本（DDG 用） |
| `private-ip.ts` | 纯函数 + DNS | isPrivateHost / isPrivateTarget（SSRF） |
| `jsonc.ts` | 纯函数 | parseJsonc（配置文件允许注释） |
| `project-root.ts` | 纯函数 | projectRoot（import.meta.url 推导） |
| `arguments.ts` | 纯函数 | parseToolArguments（模型参数串 → 对象） |
| `usage.ts` | 纯函数 | addUsage（token 用量累积） |

要点：
- 输出纪律：正文走 stdout、诊断走 stderr，且只经 logger。
- `isPrivateTarget`：先判字面量，域名则解析全部 IP 再判；不防 DNS rebinding。
- `projectRoot`：由源码位置推导（src/utils → src → 根），不依赖 cwd/环境变量。

易错点：logger 之外直接 console.log；列宽按带 ANSI 的串算。
