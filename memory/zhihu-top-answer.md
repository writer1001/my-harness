# 知乎「获赞最高的回答」走 API，不靠渲染主页
when: 要查知乎某用户获赞最高/最新/某排序的回答，或渲染知乎用户主页只拿到动态流时

用户主页 web-render 渲染出来的是按时间排序的动态流，拿不到「获赞最高」。正确路径是知乎公开 API，用 web-fetch 带 cookies="input/cookies.txt"：

1. 找 slug：`https://www.zhihu.com/api/v4/search_v3?t=general&q=<昵称>&correction=1&offset=0&limit=5`，从返回 JSON 的 `url_token` 字段取用户 slug。昵称未必等于拼音 slug，别凭昵称猜。
2. 取最高赞：`https://www.zhihu.com/api/v4/members/<slug>/answers?sort_by=voteups&limit=5`。`sort_by=voteups` 才按赞数排序（`order_by=vote_num` 不生效，会退回时间序）。
3. 赞数字段在每条回答的 `reaction.statistics.like_count`（顶层没有 voteup_count）；`content` 可能被截断（`content_need_truncated`），要看正文再抓回答详情。

注意：web-fetch 带 cookie 能过 API；纯 curl 不带签名头会 401 AuthenticationInvalidClient（code 602），不要用 curl 验证此 API。
