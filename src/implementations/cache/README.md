# cache/ —— 网络响应的磁盘缓存

| 文件 | 职责 |
|---|---|
| `response-cache.ts` | ResponseCache：按 key 存一条 JSON；TTL 过期即未命中；超条目/字节上限按最旧淘汰 |
| `index.ts` | 对外出口 |

要点：
- 谁用：`web-fetch`（键含 method+url+归一化请求头）与 `web-search`（键含查询词+条数），
  命中即**不发网络**，既省时间也省 Tavily 额度；回喂首行标 `[本地缓存命中]` 让模型知道是旧快照。
- 只缓存 GET / 2xx / 文本类响应（`isCacheableContentType`）；二进制由 file-download 落盘，那本身就是缓存。
- 失败一律静默降级为"未命中"：缓存是加速器，绝不能成为故障源；坏文件当不存在。
- 开关与参数在 config `cache` 块（省略=开启：6 小时 / 500 条 / 64MB / `.cache/web`）；
  `fromConfig` 在 enabled=false 时返回 undefined，消费方据此整条路径跳过。
- 模型可传 `use_cache=false` 跳过**读取**（要最新内容），但仍会写入；不能关掉用户的缓存开关。
- 淘汰按 (mtime, 文件名) 双键取最旧（同毫秒写入方向也确定）；单条就超字节上限的会被自己
  那轮清理删掉——上限是硬约束，宁可下次重拉。清理在写后异步触发，故上限为"最终一致"；
  断言目录状态的测试先 `await settle()`，不去赌 sleep。

易错点：把非文本/非 2xx 响应写进缓存；键里漏掉影响内容的要素（查询串、请求头）导致串数据；
缓存失败向上抛打断主流程。
