# tools/ —— 工具实现（按域分目录）与能力三元组

所有工具实现 `Tool`：自描述 + 执行；执行第一步统一走 `support/tool-args` 的
`parseToolArgs`（模型参数不可信）。目录按能力域划分：

```
web/       页面内容获取：fetch / render / crawl / site-crawl / search / html-cleaner
download/  资源获取：file-download / media-download / bulk-fetch
fs/        本地文件读写与检视：read / write / list / search-file / input-read / document-read / file-info
agent/     执行与自组织：shell / todo-write
support/   横切护栏与设施：safe-fetch / robots / path-safety / private-ip /
           output-layout / manifest / tool-args / read-cap
index.ts   对外出口（只导出工具类与 Args/Options/Parameters 契约；护栏模块深路径引用，不经 barrel）
```

| 文件 | 工具 | 说明 |
|---|---|---|
| `web/fetch-tool.ts` | web-fetch | 抓单个网页/API，SSRF + robots + readability 正文提取 + 缓存/ETag 再验证 + offset 翻页（缓存存全量，中段零网络可取） |
| `web/render-tool.ts` | web-render | 无头浏览器渲染动态页（SPA 兜底）：text/html/screenshot；frame 钻取；cookies 登录态；逐请求 SSRF 拦截 |
| `web/site-crawl-tool.ts` | site-crawl | 自建爬取循环：frontier+visited、URL 规范化去重、深度/广度/总数限幅、入队前 robots、同域节流；逐页写本地缓存（键同 web-fetch，折叠后单页零网络重取） |
| `web/crawl-tool.ts` | web-crawl | Tavily 整站爬取：map 探结构 / crawl 批量取正文（去重、robots、清洗在云端） |
| `web/search/` | web-search | Tavily（需 API Key；能力三元组） |
| `web/html-cleaner.ts` | — | HTML → 纯文本（readability 失败时的回退） |
| `download/file-download-tool.ts` | file-download | 直链文件流式下载（大小上限 + 逐跳 SSRF + robots + path-safety + 去重复用） |
| `download/media-download-tool.ts` | media-download | 媒体平台页面下载（外部依赖 yt-dlp + ffmpeg；参数数组直启、超时强杀；落盘看门狗兜底 HLS 尺寸不可见） |
| `download/bulk-fetch-tool.ts` | bulk-fetch | 清单批量下载：读 URL 清单逐条走 file-download 护栏（含 robots），汇总报告可续跑 |
| `fs/file-read-tool.ts` | file-read | 读项目内文本文件（read-cap 预检 + truncateText 截断） |
| `fs/file-write-tool.ts` | file-write | 写项目内文件（成功入账本） |
| `fs/input-read-tool.ts` | input-read | 读 input/（用户素材，只读） |
| `fs/list-dir-tool.ts` | list-dir | 列目录 |
| `fs/search-file-tool.ts` | search-file | 按名搜文件（跳过 node_modules 等） |
| `fs/document-read-tool.ts` | document-read | PDF（unpdf，逐页标记）/ DOCX（mammoth）→ 正文文本；page_from/page_to（PDF）与 offset 分段，回答任意页的内容问题 |
| `fs/file-info-tool.ts` | file-info | 产物体检：真实类型（看文件头）、图片尺寸、音视频时长编码（ffprobe） |
| `agent/shell/` | shell | 执行命令（executor 三件套） |
| `agent/todo-write-tool.ts` | todo-write | 任务清单（TodoStore/isTodoStore；落 traces/todo 的侧车文件） |
| `support/safe-fetch.ts` | — | 手动重定向 + 逐跳 SSRF 校验；fetch/download/site-crawl/robots 探测共用 |
| `support/robots.ts` | — | robots.txt 解析（UA 分组/最长前缀/Crawl-delay）+ origin 缓存（4xx 缓存、瞬时错不缓存） |
| `support/path-safety.ts` | — | 两道路径护栏 + `withinRoot`/`withinRootDir` 成品闸门 |
| `support/private-ip.ts` | — | isPrivateHost / isPrivateTarget（SSRF 地址判定） |
| `support/output-layout.ts` | — | 产物布局规则（纯函数）：output/<类型>/ 与 output/jobs/<任务>/<类型>/ |
| `support/manifest.ts` | — | 产出清单 output/manifest.jsonl：记账、盘点、同 URL 去重 |
| `support/tool-args.ts` | — | parseToolArgs：参数校验失败契约的单一来源 |
| `support/read-cap.ts` | — | stat 预检 → 再整读的统一闸门（file-read/document-read/input-read） |

要点：
- 产物布局（写文件类工具统一遵守）：零散产物 `output/<类型>/`，批量任务传 `job` 则
  `output/jobs/<任务>/<类型>/`；类型由 MIME（优先）+ 扩展名推导，共用 `support/output-layout`，
  显式 `filename` 仍可覆盖；每次成功写一行 `output/manifest.jsonl` 供去重与盘点；
  账本行带 `session`（取自 ToolContext）——面板可把产物回跳到产生它的对话。
- 能力三元组（search、shell、llm）：定义/提供/消费分离，换后端不改工具。
- 路径安全：`safeRelativeFilename`（四道 refine）+ `resolveWithin`（二次核对），越界返回 undefined。
- SSRF：协议白名单 + `isPrivateTarget`（字面量 + DNS 解析后判定）；会跟随重定向的工具
  （fetch/download/site-crawl）必须走 `support/safeFetch` 逐跳校验，防 302 指向内网绕过；
  media-download 只能首跳校（yt-dlp 内部重定向不可控）。
- 外部二进制依赖：media-download 需 PATH 上有 `yt-dlp`（装配可传 binaryPath）；音轨提取/分片合并需 `ffmpeg`。
- 动态页分工："HTTP 优先、浏览器兜底"——web-fetch 拿空壳才用 web-render；每次调用现启现关 Chromium
  （实例无跨调用状态）；`allowPrivate` 仅供测试本地服务器，不对外暴露。
- robots：开关在 config `crawl.robots`（用户所有，不是模型参数）；respect 时
  fetch/render/site-crawl/**file-download**（bulk-fetch 随 file-download 继承）先查 robots
  （路径禁入即拒；fetch/site-crawl 额外按 Crawl-delay 节流；单文件下载不做节流）。
  被禁 URL 的检查先于缓存与清单复用——旧副本不能绕开门禁。media-download 因外部进程
  无法代查，局限记在 architecture 技术债。
- 回喂口径统一：参数失败前缀 `Invalid arguments:`（tool-args）、截断标注 `[已截断/本页已截断，超出 n 字符]`
  （utils/truncate）、体量 `formatBytes`（utils/format）——模型看到的契约只有一个来源。
- 与折叠投影的配合：窗口里旧工具结果会被 core 折成 stub（见 agent-loop/README），重取通道由本层保证：
  web-fetch 缓存全量+offset 翻页；site-crawl 逐页写缓存；document-read 分页；下载类产物已落盘。stub 文案
  按工具名分级承诺（core 的 reacquireHint），不可重取的（shell/web-crawl）如实声明——新工具接入时
  须同步更新该分级，否则 stub 会给出错误的重取预期。
- 缓存：web-fetch/web-search 结果落盘（见 cache/）；web-fetch 额外存服务器指纹（ETag/
  Last-Modified），过期后条件请求再验证，304 零流量确认未变。
- 工具根目录统一 `projectRoot()`（shell 的 cwd、file/list-dir/search-file/download/render 截图的 root）。

易错点：路径只信 Zod、省二次核对；provider 里做模型排版；构造缓存 AbortSignal；
自动跟随重定向却只校原始 URL；在工具里自己发明目录结构（应走 support/output-layout）；
新工具绕过 tool-args/truncateText 手写样板（会漂移口径）。
