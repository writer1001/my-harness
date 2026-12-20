# implementations/fetcher/ —— 页面取回通道

面向平台适配器的程序接口，与面向模型的工具并列：适配器要原始标记与元信息以便解析字段，
工具要截断后的可读文本给人看。两条通道实现同一个 `PageFetcher` 契约，安全策略共用
`tools/support` 下的护栏，不在这里复制第二套。

| 文件 | 职责 |
|---|---|
| `fetcher.ts` | `FetchContent` / `FetchResult` 契约、`HttpFetcher` 与 `fetchTiered` |
| `browser-fetcher.ts` | `BrowserFetcher`：脚本生成的页面走无头浏览器取原始标记 |
| `index.ts` | 出口 |

`viaProxy` 是配置派生值，两条通道都把它列为必填构造参数，由装配层按解析后的配置注入。
组件内不从代理地址或进程环境推导：推导只发生在配置层，两处各写一份迟早分叉，
而 SSRF 判定一旦分叉，差别只会以某条通道漏拦内网地址的形式暴露。
`allowPrivate` 仍为可选，仅供测试本地服务器时显式放行。

`defaultTimeoutMs`（HTTP 通道）同为必填构造参数：单次取回的挂钟预算由每个构造处显式声明，
通道内不藏兜底——`DEFAULT_FETCH_TIMEOUT_MS`（`fetcher.ts` 导出）是共用起点。
浏览器通道的 `timeoutMs` 仍为可选，带自己的更宽缺省（脚本执行与网络静默需要更多时间），已提为文件开头的具名常量。
