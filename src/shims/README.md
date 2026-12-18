# shims/ —— 类型垫片

为没有自带类型声明的依赖补一份 `.d.ts`，让 `verbatimModuleSyntax` 下也能 `import type`。
不含运行时逻辑，只是给 TypeScript 一份形状。

| 文件 | 职责 |
|---|---|
| `mammoth.d.ts` | mammoth（docx 转 HTML）的最小类型声明，供 document-read 使用 |
