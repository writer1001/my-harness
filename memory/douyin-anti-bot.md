# 抖音两层反爬：acrawler 能过，X-Bogus 接口签名拿不到
when: 要抓抖音用户主页的视频列表/评论，或 headless 渲染抖音只拿到空壳页时

抖音首页返回空壳 HTML，里面一段 JS 调 `window.byted_acrawler.sign("", __ac_nonce)` 生成 `__ac_signature` cookie 后 `location.reload()`。第一层是 JS 挑战：headless 浏览器带 stealth（隐藏 navigator.webdriver、`--disable-blink-features=AutomationControlled`）且不拦截 image/font 资源时，能生成 `__ac_signature` 过关，页面加载出导航与简介文本。

但第二层是硬墙：用户主页的视频列表来自接口 `aweme/v1/web/aweme/post`，需要 `X-Bogus`/`a_bogus` 签名参数，这是字节混淆 JS 逆向出来的，浏览器渲染算不对——即使 acrawler 过了，`<video>` 仍只有 1 个（登录墙后的占位）。结论：简介里的 IP 属地能渲染拿到，年龄多数主页本就不公开，视频列表靠通用 headless 拿不到；要列表只能上专门的抖音爬虫（外部插件逆向 X-Bogus），不要往核心硬编码。
