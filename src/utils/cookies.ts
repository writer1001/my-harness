/**
 * cookies.ts —— Netscape cookies.txt 解析（浏览器扩展导出的通用格式）
 *
 * 格式事实标准：制表符分隔 7 列 domain / includeSubdomains / path / secure /
 * expiry / name / value；`#` 开头为注释，但 `#HttpOnly_` 前缀是特殊标记行
 * （防老工具丢字段），要当数据行处理。过期时间统一秒级；0/负数归一为 -1（会话 cookie）。
 * 纯函数、无依赖：Playwright 的 Cookie 形状在消费方（render-tool）再映射。
 */

export interface ParsedCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly expires: number;  // Unix 秒；-1 = 会话 cookie
}

export function parseNetscapeCookies(text: string): ParsedCookie[] {
  const cookies: ParsedCookie[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === '') {continue;}
    const httpOnly = /^#HttpOnly_/i.test(line);
    if (line.startsWith('#') && !httpOnly) {continue;}
    const body = httpOnly ? line.slice('#HttpOnly_'.length) : line;
    const fields = body.split('\t');
    const domain = fields[0];
    const path = fields[2];
    const secure = fields[3];
    const expires = fields[4];
    const name = fields[5];
    const value = fields[6];
    if (domain === undefined || path === undefined || secure === undefined
      || expires === undefined || name === undefined || value === undefined
      || domain === '' || name === '') {
      continue; // 残缺行静默跳过：导出文件常混入手改坏行
    }
    const expiry = Number.parseInt(expires, 10);
    cookies.push({
      domain, path, name, value,
      secure: secure.toLowerCase() === 'true',
      httpOnly,
      expires: Number.isFinite(expiry) && expiry > 0 ? expiry : -1,
    });
  }
  return cookies;
}
