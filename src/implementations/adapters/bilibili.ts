/**
 * bilibili.ts —— B 站适配器（第一个平台适配器）
 *
 * 为什么先做它：实测（docs/measurements.md）显示 B 站的公开接口在**匿名 HTTP** 下即可取到结构化
 * JSON（视频详情、投稿列表），既不需要登录态也不需要浏览器，是七个候选站里唯一"零成本可及"的。
 * 微博的访客票据要执行页面脚本，知乎/小红书要真身份，X 需要游客 cookie 且随时收紧。
 *
 * 一条反直觉的实测结论决定了这里的取用方式：**不带游客 cookie 反而能过**。带上首页种下的设备
 * 指纹后，投稿列表接口从 biz=0 变成 412 风控拒绝。所以本适配器不注入站点浏览态，走冷通道——
 * 这不是特例 hack，而是契约允许每级通道自己决定是否带浏览态（见 fetcher.ts）。
 *
 * 不做的事（明确记下来免得后人再试）：用户信息接口（`/x/space/wbi/acc/info`）返回 -352
 * "风控校验失败"，需要 wbi 签名，属协议逆向一档，按既定取舍不做；UP 主昵称改从投稿列表与
 * 视频详情里取，那两处都有。
 */
import type { FetchContent, PageFetcher } from '../fetcher/index.js';

function failure(detail: string): { readonly ok: false; readonly error: string } {
  return { ok: false, error: detail };
}

interface BiliEnvelope<TData> {
  readonly code: number;
  readonly message?: string;
  readonly data?: TData;
}

export interface BiliVideo {
  readonly bvid: string;
  readonly title: string;
  readonly uploader: string;
  readonly uploaderMid: number;
  readonly publishedAt: string;
  readonly durationSec: number;
  readonly views: number;
  readonly danmaku: number;
  readonly description: string;
  readonly parts: readonly { readonly cid: number; readonly part: string }[];
}

export interface BiliPost {
  readonly bvid: string;
  readonly title: string;
  readonly publishedAt: string;
  readonly durationSec: number;
  readonly views: number;
}

/** 业务码与风控型状态码到可读诊断的映射：必须如实报，不能让适配器把风控当成"这页没内容"。 */
const BILI_CODE_HINT: Readonly<Record<number, string>> = {
  [-352]: '风控校验失败（该接口需 wbi 签名，框架按取舍不做协议逆向）',
  [-401]: '非法访问（签名或来源校验未过）',
  [-403]: '权限不足（内容可能需要登录）',
  [-404]: '目标不存在（BV 号或 UID 有误）',
  [-799]: '请求过于频繁，已被临时限流；稍后重试，同一任务里不要连续多次调用投稿列表',
};

/** 适配器的业务结果：数据是结构化对象，失败带可读原因（不伪造空结果）。 */
export type AdapterResult<TData> =
  | { readonly ok: true; readonly data: TData; readonly via: FetchContent['channel'] }
  | { readonly ok: false; readonly error: string };

/**
 * 拆信封的结果：`data` 在这里就是必填的。
 *
 * 原先返回 `BiliEnvelope<T> | FetchFailure`，Envelope 的 data 是可选的，调用方只能再写
 * `(x as BiliEnvelope<Raw>).data as RawView` 双重断言绕过——那等于把" unwrap 已保证 data 存在"
 * 这件事实丢在类型之外，下一个人读到断言也无法知道它凭什么成立。收成窄得下的形状。
 */
type Unwrapped<TData> =
  | { readonly ok: true; readonly data: TData }
  | { readonly ok: false; readonly error: string };

/** HTTP 层与业务层两道都要过，任一不过都是失败，且失败原因要带上业务码。 */
function unwrap<TData>(content: FetchContent): Unwrapped<TData> {
  if (content.status !== 200) {
    // 412/403 在 B 站语境里就是风控拦截（实测：投稿列表对某些账号直接 412），说白比只报状态码有用。
    const wall = content.status === 412 || content.status === 403
      ? '（B 站风控拦截，该接口对部分账号或高频请求不可用）'
      : '';
    return failure(`HTTP ${content.status}${wall}（终点 ${content.finalUrl}）`);
  }
  let parsed: BiliEnvelope<TData>;
  try {
    parsed = JSON.parse(content.body) as BiliEnvelope<TData>;
  } catch {
    // 风控页会以 200 + HTML 的形式回来（实测 412 变体），这正是要避免被当成"无内容"的现场。
    return failure(`接口未返回 JSON（疑似风控页或接口变更），前 80 字节：${content.body.replace(/\s+/g, ' ').slice(0, 80)}`);
  }
  if (parsed.code !== 0) {
    const hint = BILI_CODE_HINT[parsed.code] ?? parsed.message ?? '接口报错';
    return failure(`B 站接口 code=${parsed.code}：${hint}`);
  }
  if (parsed.data === undefined || parsed.data === null) {return failure('B 站接口返回空 data');}
  return { ok: true, data: parsed.data };
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
}

/** epoch 秒 → 日期串（不带时区噪声，模型据此判断新旧足够）。 */
function day(epochSec: number): string {
  if (epochSec <= 0) {return '未知';}
  return new Date(epochSec * 1000).toISOString().slice(0, 10);
}

interface RawView {
  readonly bvid?: string;
  readonly title?: string;
  readonly desc?: string;
  readonly pubdate?: number;
  readonly duration?: number;
  readonly owner?: { readonly name?: string; readonly mid?: number };
  readonly stat?: { readonly view?: number; readonly danmaku?: number };
  readonly pages?: readonly { readonly cid?: number; readonly part?: string }[];
}

interface RawItem {
  readonly bvid?: string;
  readonly title?: string;
  readonly created?: number;
  readonly length?: string;
  readonly play?: number;
}

interface RawSearch {
  readonly list?: { readonly vlist?: Record<string, RawItem> | RawItem[] };
}

/** `mm:ss` 或 `hh:mm:ss` → 秒（投稿列表给的是字符串）。 */
function lengthToSec(length: string): number {
  const bits = length.split(':').map((b) => Number.parseInt(b, 10));
  if (bits.some((n) => !Number.isFinite(n))) {return 0;}
  return bits.reduce((acc, n) => acc * 60 + n, 0);
}

export class BilibiliAdapter {
  private readonly fetcher: PageFetcher;

  constructor(fetcher: PageFetcher) {
    this.fetcher = fetcher;
  }

  /** 视频详情：标题、UP 主、发布日、时长、播放、弹幕、简介、分 P。 */
  async video(bvid: string, signal?: AbortSignal): Promise<AdapterResult<BiliVideo>> {
    const content = await this.fetcher.fetch(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
      { referer: 'https://www.bilibili.com/', ...(signal !== undefined ? { signal } : {}) },
    );
    if (!content.ok) {return failure(content.error);}
    const envelope = unwrap<RawView>(content);
    if (!envelope.ok) {return envelope;}
    const data = envelope.data;
    const video: BiliVideo = {
      bvid: str(data.bvid) || bvid,
      title: str(data.title),
      uploader: str(data.owner?.name),
      uploaderMid: num(data.owner?.mid),
      publishedAt: day(num(data.pubdate)),
      durationSec: num(data.duration),
      views: num(data.stat?.view),
      danmaku: num(data.stat?.danmaku),
      description: (data.desc ?? '').replace(/\s+/g, ' ').trim(),
      parts: (data.pages ?? []).map((p) => ({ cid: num(p.cid), part: str(p.part) })),
    };
    return { ok: true, data: video, via: content.channel };
  }

  /**
   * 某 UP 主的投稿列表（新→旧）。
   *
   * 实测定性（docs/measurements.md）：这条能过，但**限流极严**——同一 IP 上第一次 code=0、
   * 紧接着就 -799，而对另一些账号直接 412。所以它是"一次任务里调一次可用"的性质，
   * 不适合批量遍历。走不带签名的老接口：B 站随时可能收紧，届时这里会拿到 412 或非 JSON，
   * unwrap 把"接口变了"如实报出来，而不是返回一个空列表骗过模型。
   */
  async posts(mid: string, limit: number, signal?: AbortSignal): Promise<AdapterResult<BiliPost[]>> {
    const size = Math.max(1, Math.min(30, limit));
    const content = await this.fetcher.fetch(
      `https://api.bilibili.com/x/space/arc/search?mid=${encodeURIComponent(mid)}&ps=${size}&pn=1&order=pubdate`,
      { referer: `https://space.bilibili.com/${encodeURIComponent(mid)}/`, ...(signal !== undefined ? { signal } : {}) },
    );
    if (!content.ok) {return failure(content.error);}
    const envelope = unwrap<RawSearch>(content);
    if (!envelope.ok) {return envelope;}
    const data = envelope.data;
    const list = data.list?.vlist;
    const items = Array.isArray(list) ? list : Object.values(list ?? {});
    const posts: BiliPost[] = items.slice(0, size).map((item) => ({
      bvid: str(item.bvid),
      title: str(item.title),
      publishedAt: day(num(item.created)),
      durationSec: lengthToSec(str(item.length)),
      views: num(item.play),
    }));
    return { ok: true, data: posts, via: content.channel };
  }
}

/**
 * 从用户或模型给的字符串里认出 B 站目标：BV 号、纯数字 UID、或任意 B 站链接。
 * 链接形态优先级：视频页 > 空间页，因为带 BV 的链接一定指向单个内容。
 */
export type BiliTarget
  = { readonly kind: 'video'; readonly bvid: string }
  | { readonly kind: 'user'; readonly mid: string }
  | null;

export function parseBiliTarget(input: string): BiliTarget {
  const raw = input.trim();
  if (/^BV[0-9A-Za-z]{5,}$/.test(raw)) {return { kind: 'video', bvid: raw };}
  if (/^\d{2,12}$/.test(raw)) {return { kind: 'user', mid: raw };}
  const bvid = /BV[0-9A-Za-z]{5,}/.exec(raw)?.[0];
  if (bvid !== undefined) {return { kind: 'video', bvid };}
  const mid = /space\.bilibili\.com\/(\d{2,12})/.exec(raw)?.[1];
  if (mid !== undefined) {return { kind: 'user', mid };}
  return null;
}
