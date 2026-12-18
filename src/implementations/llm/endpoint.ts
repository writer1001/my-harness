/**
 * endpoint.ts —— 端点 URL 的统一拼接构造点
 *
 * 部分网关靠 ?api-version= 这类查询参数路由。字符串相加会把路径
 * 拼到查询后面（`/v1?api=2/chat/completions`），表现为 404 或打到错误版本：
 */

/** 去除 baseUrl 尾部斜杠，path 应以 / 开头
 * 非 URL 形态（如裸主机串 localhost:3000）直接相加。 */
export function endpointUrl(baseUrl: string, path: string): string {
  const trimmed = baseUrl.replace(/\/$/, '');
  if (!URL.canParse(trimmed)) {return `${trimmed}${path}`;}
  const url = new URL(trimmed);
  url.pathname = `${url.pathname.replace(/\/$/, '')}${path}`;
  return url.toString();
}
