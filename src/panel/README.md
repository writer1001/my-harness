# panel/ —— 本地工作面板（dsh panel）

把 traces/output/cache/todo 变成可浏览、可播放、可操作的网页——治"记不住对话、jsonl 没法读"。

| 文件 | 职责 |
|---|---|
| `api.ts` | 数据装配：全部复用既有出口（trace reader/recorder、manifest、ResponseCache、path-safety、document-read），与 CLI 严格同语义，无第二套实现 |
| `views.ts` | SSR 模板 + 内联 CSS/JS（无框架无构建；浏览器 JS 只做渐进增强，禁用时页面仍完整可读） |
| `server.ts` | node:http 路由（零新依赖）；只绑 127.0.0.1，并逐请求校来源（Host + 写操作同源） |
| `sanitize.ts` | 呈现层净化：面板唯一 marked 实例；原始 HTML 转义为可见文本，链接/图片走协议白名单 |

## 路由

```
GET  /                    会话列表（?q= 搜标题/提问/回答；?status= ?profile= 精筛；?page= 分页）+ 新任务表单
POST /api/run             面板内跑一轮（urlencoded text/sessionId?/profile?）：同步非流式，完成 303 跳会话页
GET  /s/:id               时间线（骨架 SSR；工具结果两段式懒加载；底部续跑表单）
GET  /api/s/:id/m/:i      消息片段（?head=N 取头部；懒加载端点）
POST /api/s/:id/rename    改名（= dsh trace rename，追加 manual meta）
POST /api/s/:id/remove    删除（连带 todo 侧车；产物不动；UI 有确认框）
GET  /api/file?p=…        文件流（单段 Range=206，媒体拖动的前提；白名单外 403）
GET  /files               产物页（按 job→kind 分组同目录树；只列在盘文件；不显来源工具；?job/ ?kind/ ?q/ ?page）
GET  /view?p=             文件查看/播放（img/audio/video/pdf 原生；md/text/docx 内联）
GET  /input               素材页（input/ 目录浏览，同款查看器）
GET  /cache               缓存页（?since= 写入时间窗筛选 ?q/ ?page；行级删除 + 清空）
GET  /settings            设置页（config.json 全字段：providers 只读掩码、defaults/crawl/trace/cache/路径可改）
POST /api/config          保存设置（jsonc modify 局部回写：注释/键序/密钥逐字节不动；先验后写）
GET  /cache/k/:key        缓存条目正文（key 强校验 32 位十六进制）
GET  /todo                todo 快照页（空清单不列——侧车存在与否即不变式）
POST /api/files/remove    删产物/素材文件本体（账本行保留；列表只列在盘，故即刻消失）
POST /api/cache/del       单删缓存条目 {key}
POST /api/cache/clear     清空缓存（= dsh cache clear）
```

## 设计约束（改动前必读）

- **只绑 127.0.0.1，且逐请求校来源**（`rejectForeign`）。绑定只挡住局域网，挡不住本机浏览器：
  任意网页都能对 127.0.0.1 发跨源 POST（表单与简单请求不触发预检），把跑任务/删会话/
  清缓存/改配置当成自己的按钮；DNS 重绑还能让外部域名的 Host 看起来合法。
  两道闸：Host 主机名必须回环（挡重绑）；非 GET 请求带 Origin/Referer 时主机必须回环、
  `Sec-Fetch-Site` 不得为 cross-site（两者都不带的裸请求视为 curl/测试，放行）。
- **运行模型（runTurn）**：一次 POST = 现场 buildRuntime（续跑走 restoreSessionId 重放，
  与 dsh continue 同源）→ runAndRecord 同步一轮 → runtime 丢弃；面板不持会话态，
  与 CLI 永远一致。同会话/同 profile 新会话的并发双跑由路由层 running 集拦截（409）。
  非流式是设计决定：浏览器原生等 303，零 SSE 零长连接。代价要说清：trace 在 run 结束时才落，
  故面板进程被 Ctrl+C 会丢当轮（已花额度不回滚，会话也不自动命名）；长任务建议走 CLI。
- **窄窗优先**（面板常以小窗并列使用）：圆点轨道是时间线的 **grid 右列**（`minmax(0,1fr) 18px`），
  不靠 `position:fixed` 浮层、也不按宽度阈值隐藏——窄窗同样可见且不压正文；sticky 随页滚动。
  宽表一律包 `.scrollx`（横向滚动代替撑破版面）；长 URL/代码靠 `min-width:0` +
  `overflow-wrap` 不顶宽列；导航不写死高度可换行；≤700px / ≤520px 两级递减内边距与字号。
- 列表页统一模式：筛选走 GET query（select 变化即提交是渐进增强，禁用 JS 时表单按钮照常）；
  facets 取自未过滤全集；分页大小写死（会话 20 / 产物 30 / 缓存 25）。
- 设置页安全：**面板不输入也不回显密钥**（providers 只读，apiKey 仅末四位掩码）；写盘走
  jsonc modify 逐字段局部修补，先全部校验后写（非法值整单拒，不留半套修改）；
  defaults/crawl/trace/cache/profile 保存后运行态热同步，traceDir/cache.dir 标注重启生效。
- 产物归属：manifest 行带 `session`（工具从 ToolContext 写入），面板解析成会话标题回跳；
  旧行无字段显示 `—`；**来源工具（via）不再展示**。产物页只列在盘文件（现存清单语义），
  无 job 的行不单设"（零散）"节标题（任务筛选项仍可区分）；删产物不销账（账本保留）。
- 文件路由双闸（`panelPath`）：`withinRoot(projectRoot)` + **顶层白名单**（output/input/docs/profiles），
  且两级都作用在**归一化后的落点**——只判原始串首段是错的：`output/../config.json` 首段合法、
  落点却在项目根，密钥就读得到也删得掉。读页（/view）、流（/api/file）、删体（/api/files/remove）
  共用此闸；`.env`、`config.json`、`.cache` 仍从路由层面够不着。缓存键强校验 `/^[0-9a-f]{32}$/`
  （`raw(key)`/`remove(key)` 会拼路径，形状不锁死就是路径注入）。
- 呈现层净化：模型写的 markdown 只能经 `sanitize.renderMarkdown` 入页——原始 HTML（块级与行内）
  转义为可见文本（审阅要看得到标签，但不能执行），链接/图片走协议白名单（`javascript:` 一类降级为
  纯文本，控符拆写同样落网）；页面叠 CSP（default-src 'none' + 内联样式脚本 + 仅同源），`/api/file`
  带 `nosniff` 且 .html/.htm/.xhtml 按纯文本给——被爬产物不得在本面板同源执行脚本。
- 时间线**两段式懒加载**：骨架 SSR 只带元信息与锚点；入视野取 2KB 头部；点展开取全文。
  run 记录的 `folded` 水位渲染成"窗口中已折叠"徽标——模型当时所见与史实全文的差，可见。
- 版式对齐 DeepSeek：用户右气泡、工具灰色药丸、右缘圆点轨道（悬停预览/点击跳转/滚动高亮）。
  配色遵守 `utils/logger` 调色板处的语义规范（teal 锚点/slate 注脚/green·amber·rose 状态/orchid 元信息）。
  产物页不写"（零散）"节标题（任务筛选项已能区分）、不展来源工具（via）；只列在盘文件。
- 需要 config（traceDir/cache.dir 由它定），`--port` 缺省 10101，占用 fail-loud 不静默顺延。
- 输出纪律不破：stdout 只有启动一行；访问/操作日志走 stderr（仅 POST 记，GET 免噪）。
- 规模取向：一切"每次全读"（trace 数百个封顶是用户的资源秩序，非本层防御目标）；
  不建索引、不引前端框架、不引 websocket。

## 测试

`test/panel.test.ts`：列表/搜索/筛选（status 恒列三项与 facets 非空）/分页/时间线骨架/懒加载端点/
rename-remove 等价性/Range(206·后缀·越界 416)/文件闸 403（直指名·越根·白名单起头加 `..` 横移·
读写删同闸）/已删产物隐藏/来源会话解析/面板内运行（400·303·落 trace·session_N 分配）/
设置局部回写（注释保留·非法值拒）/来源校验（伪 Host·跨站 Origin/Referer·Sec-Fetch-Site）/
CSP 与 nosniff/缓存键形状/时间窗筛选/窄窗自适应（grid 轨道·scrollx·无隐藏规则）/端口占用 fail-loud。
`test/panel-sanitize.test.ts` 钉净化函数口径；`test/architecture.test.ts` 钉层间方向、stdio 唯一点、
禁用色不上屏、面板绑定与单闸与净化入口（改这些红线前先读 AGENTS.md）。
