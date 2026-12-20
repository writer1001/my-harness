# implementations/agents-md/ —— AGENTS.md 通用工程德性的提取

把仓库 `AGENTS.md` 里与"怎么写代码与文档"相关的节挑出来，供装配层拼进系统提示。
仓库开发专属内容（目录结构、构建命令、不变量）不在此列：运行时模型不开发本仓，那些对它是噪音。

| 文件 | 职责 |
|---|---|
| `store.ts` | 纯函数 `extractAgentsMdSections`：给定 markdown 文本，按节返回标题与正文 |

提取是纯函数，不读盘、不写盘、不依赖时钟；读盘、长度预算与拼装发生在 `src/app/runtime.ts`。
只取 `Documentation style` 与 `Comment convention` 两节，缺失的节跳过而不报错。
