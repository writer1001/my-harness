# bench 模块删除计划

> 目标：课程结束后移除评测适配层（Harness Bench），只保留日常 agent 能力（prompt / REPL /
> 面板 / doctor / trace / cache / prune）。
> 本文件是删除的**唯一执行依据**。执行前按"现状盘点"逐项核对，删完跑"验证清单"。

## 1. 现状盘点

`src/bench/` 是评测适配层，共 11 个文件，向内核单向依赖（`app/runtime`、`core/agent-loop`、
`config/loader`、`implementations/llm`、`types`、`utils`）。内核**没有**任何反向 import 进 bench。

但它不是完全孤立，删除前必须处理的耦合点如下。

### 1.1 反向依赖（谁 import 了 bench）

| 调用方 | 引用的符号 | 处置 |
|---|---|---|
| `src/main.ts:18` | `runBench`, `reportBenchFailure` | 删除（bench 专用入口） |
| `src/cli/doctor.ts:10` | `probeProxyEndpoint`, `runtimeProxySupported`, `selectProxySource` | **迁移保留** |
| `src/cli/doctor.ts:11` | `PREFERRED_BENCH_MODEL`, `preferPlatformModel` | **迁移保留** |
| `test/proxy-policy.test.ts:3` | `ProxyUnavailableError`, `proxyLabel`, `selectBenchProxy`, `selectProxySource` | `selectProxySource`/`proxyLabel` 迁移；`selectBenchProxy`/`ProxyUnavailableError` 随 bench 删除 |
| `test/context-inject.test.ts:6` | `preferPlatformModel` | 迁移后改 import |

### 1.2 需要迁移保留的纯函数（医生命令依赖）

| 函数 / 类型 | 当前文件 | 迁移去向 |
|---|---|---|
| `selectProxySource` + `ProxySourceChoice` | `bench/proxy.ts` | `src/utils/net-proxy.ts` |
| `runtimeProxySupported` | `bench/proxy.ts` | `src/utils/net-proxy.ts` |
| `probeProxyEndpoint` + `probe`（内部） | `bench/proxy.ts` | `src/utils/net-proxy.ts` |
| `proxyLabel` | `bench/proxy.ts` | `src/utils/net-proxy.ts` |
| `BenchEgressSource` | `bench/proxy.ts` | 迁移后改名，见 §3.3 |
| `PREFERRED_BENCH_MODEL` | `bench/model.ts` | `src/config/model-choice.ts`（改名，见 §3.3） |
| `preferPlatformModel` | `bench/model.ts` | `src/config/model-choice.ts` |

这些函数被 `doctor` 复用，是"诊断自检"而非"评测交卷"，必须保留。迁出后 bench 目录才能整删。

### 1.3 随 bench 一起删除（无外部消费者）

- `src/bench/` 全部 11 个文件：`README.md`、`attachments.ts`、`contract.ts`、`index.ts`、
  `mirror.ts`、`model.ts`、`outputs.ts`、`proxy.ts`、`redact.ts`、`run-bench.ts`、`trace-export.ts`
- `contract.ts` 的 `RESULT_OPEN` / `RESULT_CLOSE` / `MAX_TRACE_BYTES` / `CAP_LEVELS` 等常量经核对无外部引用
- `redact.ts` 无外部引用

## 2. 删除清单

### 2.1 删除（整文件 / 目录）

| 路径 | 说明 |
|---|---|
| `src/bench/` | 评测适配层整目录 |
| `test/bench-attachments.test.ts` | bench 专属测试 |
| `test/bench-e2e.test.ts` | bench 专属测试 |
| `test/bench-egress.test.ts` | bench 专属测试 |
| `test/bench-mirror.test.ts` | bench 专属测试 |
| `test/bench-trace.test.ts` | bench 专属测试（注意：内含 `pickAnswer` 的测试，删前确认无其余引用） |
| `profiles/bench.json` | bench 专属角色文件 |
| `bench-180s.json` | bench 正赛配置（含凭据，已在 .gitignore） |
| `harness-bench` | 平台评测 CLI（根目录二进制，已在 .gitignore；待确认是否本机还有别处引用） |

### 2.2 修改（删掉 bench 相关片段）

| 文件 | 改动 |
|---|---|
| `src/main.ts` | 删 `import { runBench, reportBenchFailure }`、`parsed.type === 'bench'` 分支及其 catch |
| `src/cli/parse-args.ts` | 删 `'bench'` 联合分支、`matchBenchForm`、`BenchMatch` 类型、`--baseurl`/`--key` 解析 |
| `src/cli/help.ts` | 删 `--baseurl`/`--key`/评测形态的帮助条目 |
| `src/cli/doctor.ts` | 改 import 指向 `utils/net-proxy.js` 与 `config/model-choice.js` |
| `src/config/schema.ts` | 删 `bench` 字段定义 |
| `src/config/loader.ts` | 删 `ResolvedBench` 接口、`bench` 解析段、相关注释 |
| `dsh` | 删 `BENCH_FORM` 识别分支与 `--baseurl`/`--key` 处理 |
| `config.json` | 删 `bench` 段（含注释） |
| `config.example.json` | 删 `bench` 示例段与评测说明注释 |
| `.gitignore` | 删 `bench-180s.json`、`/bench-runs/`、`harness-bench` 三行 |
| `test/proxy-policy.test.ts` | 改 import 到 `utils/net-proxy.js`；删除针对 `selectBenchProxy` 的用例（bench 专用），保留 `selectProxySource` 用例 |
| `test/context-inject.test.ts` | 改 `preferPlatformModel` 的 import 路径 |

### 2.3 文档清理

| 文件 | 改动 |
|---|---|
| `README.md` | 删"如何用于评测（Harness Bench）"章节、评测形态命令示例、目录表里 bench 行 |
| `AGENTS.md` | 删仓库布局里的 `src/bench/`、评测相关约定、bench 预算/出口/代理段落 |
| `docs/architecture.md` | 删"评测适配层"章节、bench 相关的层描述与设计段落 |
| `docs/measurements.md` | 删 bench/评测相关的实测小节（保留非评测的站点/接口实测） |

## 3. 迁移细节与注意

### 3.1 迁移顺序（关键：先迁后删）

1. 新建 `src/utils/net-proxy.ts`，把 `selectProxySource`、`runtimeProxySupported`、
   `probeProxyEndpoint`、`proxyLabel`、`probe` 迁过去；改 `doctor.ts` 和 `proxy-policy.test.ts` 的 import。
2. 新建 `src/config/model-choice.ts`，把 `PREFERRED_BENCH_MODEL`、`preferPlatformModel` 迁过去；
   改 `doctor.ts` 和 `context-inject.test.ts` 的 import。
3. 跑一次 `pnpm typecheck:all && pnpm test` 确认迁移不破坏 doctor。
4. 之后才删 `src/bench/` 与 bench 测试，同步改 §2.2 的入口与配置。
5. 最后清理文档与 .gitignore。

### 3.2 迁移的语义变化

- `ProxyUnavailableError` 的错误文案含 bench 专属措辞（"请修复 Runner 可达的代理，或由操作者
  显式配置 network.proxyOnUnavailable=direct"）。迁到 `net-proxy.ts` 后改为通用表述，不再提
  Runner 与 bench。
- `probeProxyEndpoint` 注释里"评测形态另有硬顶"之类措辞一并改写为通用表述。
- `selectProxySource` 读取 `process.env`，属于纯环境读取，迁移后语义不变。

### 3.3 命名

- `PREFERRED_BENCH_MODEL` → `PREFERRED_PLATFORM_MODEL`（去掉 bench 前缀，它描述的是平台签发的模型名）
- `BenchEgressSource` → `ProxySourceKind`（它只表示"env / config / none"，与评测出口无关）
- `ProxySourceChoice` 保持原名（本已是通用语义）

### 3.4 易错点

- `dsh` 的 `BENCH_FORM` 分支删掉后，要确认日常 prompt/repl 仍能正常解析 `--config`、`--outputdir`
  等参数——`parse-args.ts` 里 bench 与普通形态共用部分解析逻辑，删除时要逐段核对。
- `test/bench-trace.test.ts` 里 `pickAnswer` 的测试用例，若内核某处（如面板）仍引用 `pickAnswer`
  则需先确认去向；经 §1.3 核对 `pickAnswer` 仅 bench 内部使用，可随删。
- `config/loader.ts` 里 `ResolvedConfig` 的 `bench` 字段被多处引用（`buildRuntime` 等），删接口后
  要一并删这些引用；以 `typecheck:all` 为准定位残余。
- 三个 config 文件里 bench 段删除后，`config.json` 仍须能被 loader 解析（跑 §4 验证）。

## 4. 验证清单（每阶段末尾执行）

```sh
pnpm typecheck:all        # 覆盖 src + test，能发现跨文件签名断裂
pnpm test                 # 全量；删除测试文件后应全绿
grep -rn "bench\|评测\|--baseurl\|--key\|hb_result\|hb-trace" src/ test/ dsh --include='*.ts' 2>/dev/null
# 上面这条应只剩 doc 目录里有意保留的、或已迁出的通用函数
git diff --cached --check # 提交前：无空白错误
```

删除完成后，`grep -r "bench" src/` 应无命中（除迁出的 `PREFERRED_PLATFORM_MODEL` 等已改名符号）。

## 5. 不删的东西

- `src/utils/net-error.ts`：代理提示与 `proxyActiveFromEnv`，日常网络工具在用，与 bench 无关
- `src/utils/abort.ts`：取消判定，内核在用
- `dsh` 的代理导出逻辑：日常模式（非 bench）仍需要 `network.proxy` 生效
- `src/cli/doctor.ts` 本身：它只是复用了 bench 的几个纯函数，迁出后独立存活
- `src/implementations/tools/web/search/*`、`fetch-tool` 等：与评测无关的通用工具
