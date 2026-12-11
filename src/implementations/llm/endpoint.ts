/**
 * endpoint.ts —— 端点 URL 的唯一构造点
 *
 * 部分网关靠 ?api-version= 这类查询参数路由，评测给的地址也可能这么写。字符串相加会把路径
 * 拼到查询后面（`/v1?api=2/chat/completions`），表现为 404 或打到错误版本：地址读得通、
 * 请求却不照地址走，属最难归因的一类现场。同一个错误我在 provider 与清单探测里各犯过一次，
 * 所以规则收在这里，各方言与探测共用，不再各写各的拼接。
 */

/** 非 URL 形态（历史配置里可能有裸主机串）保留旧的相加行为，不新增报错面。 */
export function endpointUrl(baseUrl: string, path: string): string {
  const trimmed = baseUrl.replace(/\/$/, '');
  if (!URL.canParse(trimmed)) {return `${trimmed}${path}`;}
  const url = new URL(trimmed);
  url.pathname = `${url.pathname.replace(/\/$/, '')}${path}`;
  return url.toString();
}
