# douyin —— 抖音用户信息插件（外部插件，默认不装载）

`douyin-user` 工具：给一个抖音用户主页 URL（`https://www.douyin.com/user/MS4wLjAB...`）或
sec_user_id，读该用户的公开视频列表（标题、播放量）。

## 为什么是插件，不是核心工具

抖音的视频列表来自接口 `aweme/v1/web/aweme/post`，需要 `a_bogus`（旧版 `X-Bogus`）签名参数。
这个签名是字节混淆 JS 逆向出来的、随前端版本变化，维护成本高且高频失效。把它放进核心会让
整个框架背上一个平台专用逆向模块，违背“核心只认契约”的分层。外部插件是它的正确位置：
用户显式信任、失效时单独替换，不影响框架其余部分。

## 抖音的两层墙（为什么普通抓取不行）

1. **acrawler JS 挑战**：首次请求返回空壳 HTML，内联 JS 算 `__ac_signature` 后 `location.reload()`。
   浏览器能过（带 stealth 时 `web-render` 能生成签名），纯 HTTP 取回过不了。
2. **接口签名**：`aweme/post` 缺 `a_bogus` + `uifid` 时回 `403 Blocked by ArgusSecurityPlugin Uifid Not Found`。

所以本插件不能靠 `services.fetchText` 直取页面（只能拿空壳），必须自带签名。

## 启用

1. 填好 `index.ts` 里的 `computeABogus`：移植一份与当前 douyin.com 前端版本匹配的 `a_bogus`
   实现（社区有公开移植，需自行核对版本）。返回空串时 `douyin-user` 会明确回报“需要签名算法”，
   不会假装抓到空列表。
2. 在 `config.json` 的 `pluginDirs` 里加上 `plugins` 目录（默认空 = 不装载，这是信任开关）。

## 已知限制

- `a_bogus` 版本敏感：抖音前端一升级，签名可能失效，需要重新核对。
- 年龄：多数抖音用户主页本就不公开年龄，接口里通常没有该字段；IP 属地可从主页 HTML 拿到。
- 视频列表顺序与播放量以接口返回为准；被风控降级时可能返回空列表。
