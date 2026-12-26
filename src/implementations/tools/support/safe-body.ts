/**
 * safe-body.ts —— 响应体的体积闸门（磁盘侧 read-cap 在网络侧的对应物）
 *
 * 解决的问题：response.text() 把响应体整份读进内存，而 max_chars 截断发生在读完之后——
 * 对方发一个超大文件或"小包膨胀"的 gzip 炸弹，进程先于任何业务逻辑被撑爆。本地文件读取有
 * read-cap 先 stat 再读，本模块为网络读取提供对应的一道容量闸门。
 *
 * 两道防线：content-length 头先拒（便宜，但可被谎报或干脆缺席，gzip 时它还是压缩尺寸）；
 * 兜底是逐块累计**解码后**的字节——undici 交付的流已解压，膨胀炸弹按真实体积计数，
 * 超限即 cancel，已读部分随手丢弃。调用方拿到的是"文本或拒绝"，不存在半份正文的中间态。
 *
 * 不进这条路的：file-download（流式写盘自带上限，本就不整读进内存）。预算取多少是调用方的
 * 业务知识，这里只给建议常量。
 */
import { formatBytes } from '../../../utils/format.js';

/** web-fetch / site-crawl：正文提取前的原始页面上限，HTML 很少真到兆级。 */
export const MAX_TEXT_BODY = 4 * 1024 * 1024;
/** robots.txt：RFC 9305 建议站点控制在 512 KiB 以内，超出即异常发布。 */
export const MAX_ROBOTS_BODY = 512 * 1024;
/** 固定端点（Tavily）的成功响应：体积由服务商控制，给宽裕的兜底值即可。 */
export const MAX_API_BODY = 8 * 1024 * 1024;
/** 失败响应的摘录：只为拼错误信息，取小。 */
export const MAX_ERROR_DETAIL = 256 * 1024;

export type CappedText =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: string };

/**
 * 不打算读响应体时的唯一正确收尾：把它丢掉。
 *
 * undici 的响应体是一条被 stream 锁住的连接——既不读也不 cancel，这条连接就一直挂在
 * 连接池外面，直到 GC 或 socket 超时。单次抓取看不出来，但 site-crawl 一轮几十页、
 * bulk-fetch 上百个 URL，失败页就是这么攒起来的：越跑越慢，最后所有请求排队等连接。
 * 所以规则是"响应到手，要么读要么丢"，且丢的动作只有这一个出处。
 */
export async function discardBody(response: Response): Promise<void> {
  try {await response.body?.cancel();} catch {/* 已读完或已断开：没有残留要清 */}
}

/**
 * 按体积上限读取响应文本。空体视为空串（HEAD 与 204 的正常形态）。
 * 超限返回带上限与实际量的错误文案，调用方原样回喂或换行处理。
 */
export async function readCappedText(response: Response, maxBytes: number): Promise<CappedText> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    // 早退也要释放连接：这条分支原本直接 return，把整份响应的 stream 晾在外面。
    await discardBody(response);
    return { ok: false, error: `Response Error: 声明体积 ${formatBytes(declared)} 超过上限 ${formatBytes(maxBytes)}，拒绝读入内存` };
  }
  const body = response.body;
  if (body === null) {return { ok: true, text: '' };}

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {break;}
    if (value === undefined) {continue;}
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, error: `Response Error: 响应体超过上限 ${formatBytes(maxBytes)}（已读 ${formatBytes(received)}），拒绝整份进内存` };
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return { ok: true, text };
}
