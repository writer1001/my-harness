# src/bench —— 评测适配层（第三外壳）

与 `src/cli`（人机终端）、`src/panel`（网页面板）并列的机器外壳：把 Harness Bench Arena
的平台契约翻译成一次 headless 运行。内核不知道 bench 存在；本层不复制内核逻辑。

## 契约形态（平台硬要求，违反即该题 output_error）

```sh
dsh --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词原文>"
```

- 六参数固定；不读标准输入、无人工确认、跑完自动退出；每题在独立临时工作目录启动。
- 模型：向 `<baseurl>/chat/completions` POST，`Authorization: Bearer <key>`；参数不含模型名。
- 交卷顺序：**先写完并关闭产物与轨迹文件**，再在 stdout 打印一对 `<hb_result>` 包住的
  单个 JSON 对象（`answer`/`outputs`/`trace` 三字段齐备），然后 exit 0。标记外内容平台忽略，
  所以一切日志走 stderr（logger 单口）。
- trace：`<工作目录>/hb-trace.jsonl`，每行一个完整对象、无空行、无内嵌数组、seq 从 0 连续。
- outputs：`path` 相对工作目录（保留目录结构），`content` 是一句非空简介（不是全文）。
- 凭据卫生：key 不出现在 answer、日志、trace 三处（离开进程的文字统一过 `redact`，含本地搜索 key）。

## 职责表

| 文件 | 职责 |
|---|---|
| `run-bench.ts` | 主流程：读配置→钉落点→定模型名→装配→跑一轮→收尾三连（轨迹→盘点→标记）|
| `trace-export.ts` | 会话窗口 → 平台轨迹行（assistant 调用与 tool 结果合并成行；数组摊平）|
| `outputs.ts` | 运行前后两次目录快照求差集 = 产物清单；简介取文本首行，二进制给名称体积 |
| `redact.ts` | 凭据替换网（输出、日志、轨迹共用）|

## 关键决策

- **落点全部钉进工作目录**：traceDir、缓存、文件工具 root 都指向启动时的 cwd。写到仓库根
  会把上一题的状态带进下一题（跨题串数据），且违反"独立临时目录"的前提。
- **模型名三级取信**：`bench.model` 配置 → `GET /models` 第一项 → `llmProviders[0].model`。
  每级留 stderr 依据。**跑真实评测前必须确认命中的是哪一级**——平台网关多半按 key 路由，
  但模型名发错至少该看得见证据。
- **整题预算与单调用硬顶**：预算到点 = 运行级取消（循环补全配对后带已有部分交卷），
  不是进程被杀。`toolCapMs` 连"工具自声明豁免"也封顶——media/bulk 这类长任务工具声明的
  十几分钟豁免在 540 秒一题的预算下就是吞金兽（`agent-loop` 的 `toolTimeoutCapMs`）。
- **产物盘点用目录差集而不是记账**：模型可能用 shell 重定向造文件，只有文件系统事实
  对两条路都成立。排除 `traces/`、`.cache/`、`output/manifest.jsonl`、`hb-trace.jsonl`。
- **退出码**：能交卷（哪怕答案是"运行失败：原因"）就 exit 0；只有进程级失败
  （配置读不到、装配炸、轨迹写不进）才非零——交不出块才是真没交。
- **交卷后 `process.exit(0)`**：结果块经 `writeAnswerSync`（fd 1 同步写）落定再退，
  不赌保活连接与计时器自己散场。

## 复用个人配置是有意取舍

bench 走 `--config` 缺省链（工作目录→仓库根 config.json），于是评测会使用你本地的
Tavily key、代理与爬取策略。理由：websearch 类题目没搜索几乎做不动，而"不放宽闸门"
的红线要求搜索链路原样跑。**代价要认**：评测烧你 Tavily 免费额度；代理开着时评测出口
= 你的代理。不接受就把 `search.apiKey` 换成专用 key，或在 `--config` 指一份精简副本。

## 易错点

- 标记必须是 stdout 上**唯一**一组 `<hb_result>`；正文答案只进块内 `answer` 字段，
  不要再 writeAnswer 一遍（`dsh prompt` 的旧路径不适用于 bench）。
- trace 每行不得有数组字段：`arguments` 里的数组值会被摊平成 JSON 串（平台对"内嵌数组"
  判违规；对象是示例里合法的那一半）。
- `content` 简介不能空白（含全空格）：`outputs.ts` 每条出口保证非空，改动时别破坏这条。
- 别为通过校验放宽 robots/SSRF/凭据名单——宁可该题做错，不可闸门让路（AGENTS.md 不变量）。
- 单题时限若与平台缺省 600s 不同，改 `bench.budgetMs`（保持 ≈ 时限 − 60s）。
- 本地自测：`pnpm test test/bench-e2e.test.ts`（内建 mock 模型服务，零真实凭据零外网）。
