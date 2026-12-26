# bench 模块删除计划（2026-12-21 复核修订）

> 目标：课程结束后移除评测适配层（Harness Bench），只保留日常 agent 能力（prompt / REPL /
> 面板 / doctor / trace / cache / prune）。
> 本文件是删除的**唯一执行依据**。执行前按"现状盘点"逐项核对，删完跑"验证清单"。
> 本次修订基于 2026-12-21 的全面代码复核，替换 2025-12 旧版（测试已重组、符号有增减、若干引用点旧版遗漏）。

## 1. 现状盘点

`src/bench/` 是评测适配层，共 11 个文件：`README.md`、`attachments.ts`、`contract.ts`、`index.ts`、
`mirror.ts`、`model.ts`、`outputs.ts`、`proxy.ts`、`redact.ts`、`run-bench.ts`、`trace-export.ts`。
向内核单向依赖（`app/runtime`、`core/agent-loop`、`config/loader`、`implementations/llm`、`types`、`utils`）。
内核**没有**任何反向 import 进 bench。

### 1.1 反向依赖（src 侧谁 import 了 bench）

| 调用方 | 引用的符号 | 处置 |
|---|---|---|
| `src/main.ts:18` | `runBench`, `reportBenchFailure` | 删除（bench 专用入口，含 44-56 行分支） |
| `src/cli/doctor.ts:10` | `probeProxyEndpoint`, `runtimeProxySupported`, `selectProxySource` | **迁移保留** |
| `src/cli/doctor.ts:11` | `PREFERRED_BENCH_MODEL`, `preferPlatformModel` | **迁移保留** |
| `src/cli/doctor.ts:83-90` | `config.bench` 读取 + 「评测预算」诊断块 | **删除**（bench 专属诊断） |
| `src/cli/help.ts:52` | 评测形态帮助条目 | 删除该条目 |
| `src/config/loader.ts:121,205-220` | `ResolvedBench` 接口 + bench 解析段 | 删除接口与解析段 |
| `src/config/loader.ts:307` | 归一化块遍历含 `'bench'` | 从数组移除 `'bench'` |
| `src/config/schema.ts:140-167` | `bench` Zod 块 | 删除该块 |

### 1.2 需要迁移保留的纯函数（医生命令依赖）

| 函数 / 类型 | 当前文件 | 迁移去向 |
|---|---|---|
| `selectProxySource` + `ProxySourceChoice` | `bench/proxy.ts` | `src/utils/net-proxy.ts` |
| `runtimeProxySupported` | `bench/proxy.ts` | `src/utils/net-proxy.ts` |
| `probeProxyEndpoint` + `probe`（内部） | `bench/proxy.ts` | `src/utils/net-proxy.ts` |
| `proxyLabel` | `bench/proxy.ts` | `src/utils/net-proxy.ts` |
| `BenchEgressSource` | `bench/proxy.ts` | 迁移后改名 `ProxySourceKind`（见 §3.3） |
| `PREFERRED_BENCH_MODEL` | `bench/model.ts` | `src/config/model-choice.ts`（改名 `PREFERRED_PLATFORM_MODEL`） |
| `preferPlatformModel` | `bench/model.ts` | `src/config/model-choice.ts` |

这些被 `doctor` 复用，是"诊断自检"而非"评测交卷"，必须保留。迁出后 bench 目录才能整删。

### 1.3 随 bench 一起删除（无 src 外部消费者，仅 bench 自身或 bench 测试引用）

- `src/bench/` 全部 11 个文件
- `run-bench.ts` 的 `benchScopedConfig`（题内配额注入，bench 核心机制）、`pickAnswer`、`promptContent`、`platformHost`、`reportBenchFailure`
- `outputs.ts` 的 `writtenPaths`（bench 测试引用，无 src 外部消费）
- `trace-export.ts` 的 `flattenValue`、`clip`、`exportTraceLines`
- `redact.ts` 的 `redact`、`secretValues`
- `proxy.ts` 的 `selectBenchProxy`、`ProxyUnavailableError`、`BenchEgress`、`BenchEgressChoice`
- `contract.ts` 的 `RESULT_OPEN`/`RESULT_CLOSE`/`MAX_TRACE_BYTES`/`CAP_LEVELS`/`SUBMIT_CAPS` 等常量

## 2. 删除清单

### 2.1 删除（整文件 / 目录）

| 路径 | 说明 |
|---|---|
| `src/bench/` | 评测适配层整目录 |
| `test/bench/` | bench 专属测试整目录（5 个文件，见下） |
| `profiles/bench.json` | bench 专属角色文件 |
| `bench-180s.json` | bench 正赛配置（含凭据，已在 .gitignore） |
| `bench-runs/` | 评测运行产物目录（实际存在，需整删） |
| `harness-bench` | 平台评测 CLI（根目录二进制，12MB，已在 .gitignore） |

`test/bench/` 下 5 个文件：`bench-attachments.test.ts`、`bench-e2e.test.ts`、`bench-egress.test.ts`、
`bench-mirror.test.ts`、`bench-trace.test.ts`。其中 `bench-trace.test.ts` 含 `pickAnswer` 测试
（`pickAnswer` 无 src 外部消费，确认可随删）。

### 2.2 修改（删掉 bench 相关片段）

**src：**

| 文件 | 改动 |
|---|---|
| `src/main.ts` | 删 `import { runBench, reportBenchFailure }`、44-56 行 `parsed.type === 'bench'` 分支及其 catch |
| `src/cli/parse-args.ts` | 删 `type: 'bench'` 联合分支（12 行）、31-33 行 `matchBenchForm` 调用、279-296 行 `BenchMatch` 类型与 `matchBenchForm` 函数、`--baseurl`/`--key` 解析 |
| `src/cli/help.ts` | 删 52 行评测形态帮助条目（以及 help 里其它 `--baseurl`/`--key` 提及） |
| `src/cli/doctor.ts` | 删 `config.bench` 读取与「评测预算」诊断块（83-90 行）；import 改指向 `utils/net-proxy.js` 与 `config/model-choice.js` |
| `src/config/schema.ts` | 删 140-167 行 `bench` Zod 块 |
| `src/config/loader.ts` | 删 `ResolvedBench` 接口（82-96 行）、`ResolvedConfig.bench` 字段（121 行）、bench 解析段（205-220 行）、307 行归一化块遍历里的 `'bench'` |

**根 / 配置：**

| 文件 | 改动 |
|---|---|
| `dsh` | 删 `BENCH_FORM` 识别（42-53 行）与 61 行起的 bench 分支、`--baseurl`/`--key` 处理 |
| `config.json` | 删 70-85 行 `bench` 段（含注释） |
| `.gitignore` | 删 `bench-*.json`、`/bench-runs/`、`harness-bench` 三行（第 7、20、27 行） |

> 注：`config.example.json` **无 bench 段**（复核确认），无需改。

**test（bench 机制引用，逐文件处理）：**

| 文件 | 改动 |
|---|---|
| `test/bench/` | 整目录删除（5 个文件） |
| `test/tools/proxy-policy.test.ts` | 改 `selectProxySource`/`proxyLabel` import 到 `utils/net-proxy.js`；删除 `selectBenchProxy`/`ProxyUnavailableError` 用例（bench 专用），保留 `selectProxySource` 用例 |
| `test/core/context-inject.test.ts` | `preferPlatformModel` import 改到 `config/model-choice.js`；删除 parseArgs bench 形态用例（95-97 行），保留 101-103 行 `preferPlatformModel` 用例 |
| `test/config/parse-args.test.ts` | 删除 bench 形态用例（18-50 行） |
| `test/llm/peer-upgrades.test.ts` | 删 `benchScopedConfig` import 与 170-190 行「配置旋钮与模型探测口径」测试的 bench 部分；保留「日常配额为 0」断言，删 `cfg.bench.*` 断言与 `benchScopedConfig` 调用 |
| `test/config/load-config.test.ts` | 删 `config.bench.*` 断言（87-91、233-242 行）与 bench 块用例 |
| `test/config/doctor.test.ts` | 删「角色 bench · 2 个后端」断言（254 行）与 bench 配置构造（71 行） |
| `test/core/subagent.test.ts` | 删 199 行内联 `bench:` 字段 |
| `test/panel/panel.test.ts` | 删 63 行内联 `bench:` 字段 |
| `test/misc/memory.test.ts` | 删 264 行内联 `bench:` 字段 |
| `test/core/profile-change.test.ts` | 删 `profile: 'bench'` 相关用例（39、58-59、72-77 行） |
| `test/misc/architecture.test.ts` | 删 52 行 `observability` 名单里的 `'bench'` |
| `test/llm/search-fallback.test.ts` | 仅注释提及 bench-egress（6 行），删注释措辞即可 |

### 2.3 文档清理

| 文件 | 改动 |
|---|---|
| `README.md` | 删 107-113 行「如何用于评测（Harness Bench）」章节、96/101-102 行评测形态命令示例、180 行目录表 bench 行 |
| `AGENTS.md` | 删 52 行仓库布局 `src/bench/`、65 行测试目录 bench、247 行代理预检段、255-258 行适配器 shell 约定里 bench 专属部分 |
| `docs/architecture.md` | 删「评测适配层」章节与 bench 相关层描述、设计段落 |
| `docs/measurements.md` | 删 bench/评测相关实测小节（保留非评测的站点/接口实测） |

## 3. 迁移细节与注意

### 3.1 迁移顺序（关键：先迁后删）

1. 新建 `src/utils/net-proxy.ts`，迁 `selectProxySource`、`runtimeProxySupported`、`probeProxyEndpoint`、`proxyLabel`、`probe`；改 `doctor.ts` 与 `proxy-policy.test.ts` 的 import。
2. 新建 `src/config/model-choice.ts`，迁 `PREFERRED_BENCH_MODEL`、`preferPlatformModel`；改 `doctor.ts` 与 `context-inject.test.ts` 的 import。
3. 跑 `pnpm typecheck:all && pnpm test` 确认迁移不破坏 doctor。
4. 之后删 `src/bench/` 与 `test/bench/`，同步改 §2.2 的入口、配置与测试。
5. 最后清理文档与 .gitignore，删 `bench-runs/`、`harness-bench`、`bench-180s.json`。

### 3.2 迁移的语义变化

- `ProxyUnavailableError` 错误文案含 bench 专属措辞（"请修复 Runner 可达的代理，或由操作者显式配置
  network.proxyOnUnavailable=direct"）。迁到 `net-proxy.ts` 后改通用表述，不提 Runner 与 bench。
- `probeProxyEndpoint` 注释里"评测形态另有硬顶"之类措辞一并改写为通用表述。
- `selectProxySource` 读取 `process.env`，纯环境读取，迁移后语义不变。

### 3.3 命名

- `PREFERRED_BENCH_MODEL` → `PREFERRED_PLATFORM_MODEL`（描述平台签发的模型名，非评测专用）
- `BenchEgressSource` → `ProxySourceKind`（表示 env / config / none，与评测出口无关）
- `ProxySourceChoice` 保持原名（已通用语义）

### 3.4 易错点（复核确认）

- **`doctor.ts` 的「评测预算」诊断块（83-90 行）**读 `config.bench`，删除 `ResolvedBench` 后必须一并删——
  旧版计划只提改 import，漏了这段；漏删会 typecheck 报 `config.bench` 不存在。
- **`benchScopedConfig`（run-bench.ts:317）**是题内配额注入机制，随 bench 删；其消费者
  `peer-upgrades.test.ts` 与 `bench-mirror.test.ts` 需同步删/改。
- **`config/loader.ts` 的 `bench` 字段**：`app/runtime.ts` 已不读 `config.bench`（复核确认），
  删接口后不会牵连 runtime；但 `doctor.ts` 与 `benchScopedConfig` 是仅剩的消费者，删前先处理。
- **`dsh` 的 `BENCH_FORM` 分支**：删后确认日常 prompt/repl 仍能解析 `--config`、`--outputdir`；
  `parse-args.ts` 里 bench 与普通形态共用部分解析逻辑，逐段核对。
- **`config.json` bench 段删除后**，仍须能被 loader 解析（跑 §4 验证）。

## 4. 验证清单（每阶段末尾执行）

```sh
pnpm typecheck:all        # 覆盖 src + test，能发现跨文件签名断裂
pnpm test                 # 全量；删除测试后应全绿
grep -rn "bench\|评测\|--baseurl\|--key\|hb_result\|hb-trace" src/ test/ dsh --include='*.ts' 2>/dev/null
# 上面应只剩 doc 目录里有意保留的、或已迁出改名的通用函数
git diff --cached --check # 提交前：无空白错误
```

删除完成后，`grep -rn "bench" src/ test/ --include='*.ts'` 应无命中（除已改名的
`PREFERRED_PLATFORM_MODEL`/`ProxySourceKind` 等迁移符号）。

## 5. 不删的东西

- `src/utils/net-error.ts`：代理提示与 `proxyActiveFromEnv`，日常网络工具在用，与 bench 无关
- `src/utils/abort.ts`：取消判定，内核在用
- `dsh` 的代理导出逻辑：日常模式（非 bench）仍需 `network.proxy` 生效
- `src/cli/doctor.ts` 本身：只复用 bench 几个纯函数，迁出后独立存活
- `src/implementations/tools/web/search/*`、`fetch-tool` 等：与评测无关的通用工具
- `test/config/doctor.test.ts`、`test/config/load-config.test.ts` 等**非 bench 专属**测试文件本身保留，
  只删其中 bench 相关断言
