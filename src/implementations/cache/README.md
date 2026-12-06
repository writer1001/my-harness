# cache/ —— 网络响应的磁盘缓存

| 文件 | 职责 |
|---|---|
| `response-cache.ts` | ResponseCache：按 key 存一条 JSON；TTL 内直接命中，过期带 ETag 条件再验证；超条目/字节上限按最旧淘汰 |
| `index.ts` | 对外出口 |

要点：
- 谁用：`web-fetch`（键含 url+归一化请求头）与 `web-search`（键含查询词+条数），
  `site-crawl`（逐页以 web-fetch 的无头键写入，使模型在窗口折叠后能用 web-fetch 单页零网络重取），
  命中即**不发网络**，既省时间也省 Tavily 额度；回喂首行标注来源（命中/304再验证/旧副本）
  让模型知道数据新鲜度。
- 两级新鲜度：TTL 内直接返回（零请求）；过期后若条目存有服务器指纹（ETag 优先，
  Last-Modified 备选），发条件请求（If-None-Match / If-Modified-Since）——304 表示"没变"，
  刷新时间窗复用旧副本（增量重爬的标准姿势）；再验证请求本身失败时降级返回旧副本
  （stale 优于无）。
- 只缓存 GET / 2xx / 文本类响应（`isCacheableContentType`）；二进制由 file-download 落盘，那本身就是缓存。
- 失败一律静默降级为"未命中"：缓存是加速器，绝不能成为故障源；坏文件当不存在。
- 开关与参数在 config `cache` 块（省略=开启：6 小时 / 500 条 / 64MB / `.cache/web`）；
  `fromConfig` 在 enabled=false 时返回 undefined，消费方据此整条路径跳过。
- 存的是**提取后正文全量**（max_chars 截断只发生在返回模型那一刻，不进缓存）：缓存是内容真源，
  窗口只是投影——折叠投影的重取承诺（"重发即命中"）建立在这条上；配合 web-fetch 的 offset
  可零网络取任意中段。
- 手动治理：`stats()` 报条目/体积、`list()` 面板视图（元数据降序）、`raw(key)` 无视 TTL 取正文
  （面板"看内容"，非模型取回路径）、`remove(key)` 单删（键形状自校）、`clear()` 只删目录内
  *.json（用户可能放的杂物不碰），供 `dsh cache stat/clear` 与面板；自动治理（TTL/淘汰）照旧。
- 模型可传 `use_cache=false` 跳过**读取**（要最新内容），但仍会写入；不能关掉用户的缓存开关。
- 与 robots 的关系：web-fetch 与 file-download 里 robots 检查都**先于**缓存/清单复用——
  被禁 URL 靠旧副本也吐不出来（旧副本不能绕门禁）。
- 配置形状 `CacheConfig` 是类型契约（`types/cache.ts`）；本模块只消费 loader 解析后的结果，
  用户侧校验 schema 在 `config/schema.ts`。
- 淘汰按 (mtime, 文件名) 双键取最旧（同毫秒写入方向也确定）；单条就超字节上限的会被自己
  那轮清理删掉——上限是硬约束，宁可下次重拉。清理在写后异步触发；断言目录状态的测试
  先 `await settle()`，不去赌 sleep。

易错点：把非文本/非 2xx 响应写进缓存；键里漏掉影响内容的要素（查询串、请求头）导致串数据；
缓存失败向上抛打断主流程；把条件请求的 304 当失败处理。
