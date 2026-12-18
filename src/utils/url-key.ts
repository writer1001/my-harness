/**
 * url-key.ts —— URL 归一化：判定"是不是同一个页面"的统一口径
 *
 * 解决的问题：检索结果里同一条内容常以不同写法出现（带 #anchor、带 ?utm_source=、
 * 默认端口显式写出），按原始字符串去重等于没去重——同一个页面会占掉多份上下文与
 * 多次抓取额度。归一化后，检索去重与抓取命中归因才能对"同一页"达成一致。
 *
 * 只做无损的等价变换：去片段、去默认端口、删已知跟踪参数。不排序查询串、不改大小写、
 * 不删未知参数——那些会改变页面语义（不少站点靠 query 路由内容）。
 */

/** 跟踪参数：删掉不影响页面内容，只影响统计归因。 */
const TRACKING_PARAM = /^(?:utm_.+|fbclid|gclid|msclkid|yclid|spm|from|isappinstalled)$/i;

/**
 * 归一化一个绝对 URL。
 * @param input - URL 字符串或 URL 对象。
 * @returns 归一化后的 href；不是 http(s) 或解析失败时返回 undefined（调用方据此丢弃该条）。
 */
export function urlKey(input: string | URL): string | undefined {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {return undefined;}

  // 片段永不发往服务端：同一页的 #a 与 #b 是同一份正文。
  url.hash = '';
  if ((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443')) {
    url.port = '';
  }
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAM.test(key)) {url.searchParams.delete(key);}
  }
  return url.href;
}

/**
 * 按归一化 URL 去重，保留首次出现的顺序。
 * @param items - 待去重的条目。
 * @param urlOf - 取条目 URL 的函数。
 * @returns 去重后的条目（无有效 URL 的条目一律丢弃——没有可核对的地址就无法去重与引用）。
 */
export function dedupeByUrl<T>(items: readonly T[], urlOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = urlKey(urlOf(item));
    if (key === undefined || seen.has(key)) {continue;}
    seen.add(key);
    out.push(item);
  }
  return out;
}
