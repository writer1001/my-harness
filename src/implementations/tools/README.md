# tools/ —— 工具实现与能力三元组

所有工具实现 `Tool`：自描述 + 执行；执行第一步 Zod 自校验（参数不可信）。

| 文件/目录 | 工具 | 说明 |
|---|---|---|
| `fetch-tool.ts` | web-fetch | 抓单个网页/API，SSRF + readability 正文提取 |
| `render-tool.ts` | web-render | 无头浏览器渲染动态页（SPA 兜底）：text/html/screenshot；frame 钻取；cookies 登录态；逐请求 SSRF 拦截 |
| `crawl-tool.ts` | web-crawl | Tavily 整站爬取：map 探结构 / crawl 批量取正文（去重、robots、清洗在云端） |
| `file-download-tool.ts` | file-download | 直链文件流式下载（音视频/文档；大小上限 + 逐跳 SSRF + path-safety） |
| `media-download-tool.ts` | media-download | 媒体平台页面下载（外部依赖 yt-dlp + ffmpeg；参数数组直启、超时强杀；落盘看门狗兜底 HLS 尺寸不可见时的 max_mb） |
| `search/` | web-search | Tavily（需 API Key；能力三元组） |
| `file-info-tool.ts` | file-info | 产物体检：真实类型（看文件头）、图片尺寸、音视频时长编码（ffprobe） |
| `output-layout.ts` | — | 产物布局规则（纯函数）：output/<类型>/ 与 output/jobs/<任务>/<类型>/ |
| `manifest.ts` | — | 产出清单 output/manifest.jsonl：记账、盘点、同 URL 去重 |
| `safe-fetch.ts` | — | web-fetch/file-download 共用：手动重定向 + 逐跳 SSRF 校验 |
| `robots.ts` | — | robots.txt 解析（UA 分组/最长前缀/Crawl-delay）+ origin 缓存（4xx 缓存、瞬时错不缓存） |
| `file-write-tool.ts` | file-write | 写项目内文件 |
| `file-read-tool.ts` | file-read | 读项目内文件 |
| `input-read-tool.ts` | input-read | 读 input/（用户素材） |
| `shell/` | shell | 执行命令（executor 三件套） |
| `list-dir-tool.ts` | list-dir | 列目录 |
| `search-file-tool.ts` | search-file | 按名搜文件（跳过 node_modules 等） |
| `todo-write-tool.ts` | todo-write | 任务清单（TodoStore/isTodoStore；落 traces/session 的 todo 文件） |
| `path-safety.ts` | — | 文件/目录/搜索/shell 共用的两道路径护栏 |
| `index.ts` | — | 对外出口 |

要点：
- 产物布局（写文件类工具统一遵守）：零散产物 `output/<类型>/`，批量任务传 `job` 则
  `output/jobs/<任务>/<类型>/`；类型由 MIME（优先）+ 扩展名推导，共用 `output-layout`，
  显式 `filename` 仍可覆盖；每次成功写一行 `output/manifest.jsonl` 供去重与盘点。
- 能力三元组（search、shell、llm）：定义/提供/消费分离，换后端不改工具。
- 路径安全：`safeRelativeFilename`（四道 refine）+ `resolveWithin`（二次核对），越界返回 undefined。
- SSRF：协议白名单 + `isPrivateTarget`（字面量 + DNS 解析后判定）；会跟随重定向的工具（fetch/download）
  必须走 `safeFetch` 逐跳校验，防 302 指向内网绕过；media-download 只能首跳校（yt-dlp 内部重定向不可控）。
- 外部二进制依赖：media-download 需 PATH 上有 `yt-dlp`（装配可传 binaryPath）；音轨提取/分片合并需 `ffmpeg`。
- 动态页分工："HTTP 优先、浏览器兜底"——web-fetch 拿空壳才用 web-render；每次调用现启现关 Chromium
  （实例无跨调用状态）；`allowPrivate` 仅供测试本地服务器，不对外暴露。
- robots：开关在 config `crawl.robots`（用户所有，不是模型参数）；respect 时 fetch/render 先查
  robots（路径禁入即拒、fetch 额外按 Crawl-delay 同域节流）；拉不到 fail-open。
- 工具根目录统一 `projectRoot()`（shell 的 cwd、file/list-dir/search-file/download/render 截图的 root）。

易错点：路径只信 Zod、省二次核对；provider 里做模型排版；构造缓存 AbortSignal；
自动跟随重定向却只校原始 URL；在工具里自己发明目录结构（应走 output-layout）。
