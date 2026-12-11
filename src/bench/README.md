# 评测适配层

Runner 在每题独立目录执行 `dsh --baseurl <地址> --key <凭据> prompt "<题目>"`。程序不读取标准
输入，保留六参数形式下的题目原文。产物和 `hb-trace.jsonl` 关盘后，stdout 输出一组 `<hb_result>`
标记，诊断走 stderr。交卷成功退出 0，不等于答题成功。

## 模型和视觉

**平台模型能看图就必须开启视觉**：设置 `bench.supportsVision: true`，或确认继承项已声明支持。显式
Markdown HTTP(S) 图片链接随原题文本作为图片片段交给平台模型。普通链接不猜成图片；其他附件格式未验证。
`bench.providerIndex` 缺省 0，继承该项能力声明，`bench.supportsVision`、`bench.supportsTools` 可显式覆盖。
平台固定 OpenAI Chat 方言、地址和凭据，不继承本地地址、凭据或方言。模型名依次取 `bench.model`、
平台 `/models` 首项、所选后端的模型名。stderr 首条评测诊断显示实际模型主机，不显示凭据。

## 预算、提交与留痕

- `bench.budgetMs` 默认 500 秒，包括启动后的装配和探测；`bench.finalizeReserveMs` 默认 30 秒，
  工作在两者之差处截止。工具截止不超过 `bench.toolCapMs`、原有效截止或剩余工作时间中的最小值；
  不再开新轮时按 `cancelled` 收场。若平台单题时限更短，调低预算。同步阻塞和外部强杀仍可能打断交卷。
- 轨迹每行一个 JSON 对象，无数组字段或空行。单条工具 `result` 至多 4000 字符，截断注明原始长度。
  输出按修改时间取最新 30 项，同时间按路径排序，答案注明省略数。路径相对于题目目录。
- 真实 `usage` 存在时写入结果 JSON、最后一条轨迹和本地摘要，累计值只写一次，不给每条重复计账；
  缺失就省略。平台是否识别新增字段仍需实测。
- `bench.persist` 默认开；`bench.persistDir` 默认 `bench-runs`，是仓库根下单级目录名。每题镜像
  `hb-trace.jsonl`、`hb-result.txt` 和 `summary.jsonl`，成功后追加 `index.jsonl`。镜像最多等待 5 秒且
  受剩余总预算约束，失败不阻断交卷。镜像保留题面与答案，默认目录已忽略；自定义目录请自行排除。
  原结果里的临时路径不会重写，镜像不复制产物文件本体。
- 内部 `traceDir` 保持题内隔离。响应缓存沿用 `cache.dir`，评测只读，不写入、不刷新；冷缓存不会因
  评测自动变热。搜索继续使用配置中的独立搜索凭据，模型请求只使用 Runner 注入的凭据。

本地验收：`pnpm test test/bench-e2e.test.ts test/bench-trace.test.ts test/bench-mirror.test.ts`。
