/**
 * bilibili-tool.ts —— 把 B 站适配器包装成模型能调的工具
 *
 * 薄壳一层，理由有两个：一是模型面需要参数校验与可读排版，这些不属于适配器；二是将来
 * 外部插件加载通路打通后，适配器可以直接外置而工具壳的形态不变。
 *
 * 与通用抓取工具的分工：`web-fetch` 拿的是页面文本，字段要模型自己从几万字符里找；本工具
 * 直接给结构化结果（标题/UP/发布日/播放/分P），问"B站这个UP主最近发了什么"时一发就够。
 * 拿不到时的态度与通用工具不同：接口收紧、风控、非 JSON 都如实报为失败，绝不回一个空列表——
 * 空列表会被模型读成"这个人没发过东西"，那是采集工具最难查的失效形式。
 */
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { parseToolArgs } from '../support/tool-args.js';
import { HttpFetcher, DEFAULT_FETCH_TIMEOUT_MS, type PageFetcher } from '../../fetcher/index.js';
import { BilibiliAdapter, parseBiliTarget, type BiliPost, type BiliVideo } from '../../adapters/bilibili.js';

export const bilibiliParameters = z.object({
  target: z.string().min(2).describe('B 站目标：BV 号、UP 主数字 UID，或 bilibili.com 的视频页/空间页链接'),
  mode: z.enum(['auto', 'video', 'posts']).default('auto').optional()
    .describe('auto=按目标形态自动选；video=取单个视频详情；posts=取该 UP 主最新投稿列表'),
  limit: z.number().int().min(1).max(30).default(10).optional()
    .describe('posts 模式取几条（默认 10，上限 30）'),
});

export type BilibiliArgs = z.infer<typeof bilibiliParameters>;

export interface BilibiliToolOptions {
  readonly fetcher?: PageFetcher;   // 测试注入；缺省用冷 HTTP 通道
  /** 装配层按代理解析注入：冷 HTTP 通道据此决定 SSRF 是否只按字面量判。 */
  readonly viaProxy: boolean;
}

export class BilibiliTool implements Tool {
  readonly name = 'bilibili';
  // 纯只读：同轮相邻调用可并行执行（AgentLoop 按本声明分组，结果按调用序写回）。
  // 刻意不声明并发：投稿列表接口在同轮连发时后续请求会被拒绝。
  readonly description =
    '读取 B 站（bilibili）的结构化信息：给 BV 号或视频链接返回标题、UP 主、发布日期、时长、播放与弹幕数、'
    + '简介、分 P 列表；给 UID 或空间链接返回该 UP 主最新投稿列表（标题/BV/日期/播放）。'
    + '比 web-fetch 抓 B 站页面更省也更准——后者给的是几万字符网页文本。'
    + '只能读公开内容。注意用量：视频详情可反复调，而**投稿列表接口限流极严**，'
    + '同一任务里请只调一次（连续调会收到"请求过于频繁"，部分账号直接拒绝）；'
    + '报风控或接口错时只能说"本次没读到"，绝不能据此断定该内容不存在。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(bilibiliParameters);
  /** 单次调用最多两发接口请求，留足重试与取消余量。 */
  readonly timeoutMs = 120_000;

  private readonly adapter: BilibiliAdapter;

  constructor(options: BilibiliToolOptions) {
    // 不注入站点浏览态：带游客 cookie 访问该接口可能被风控拒绝。
    this.adapter = new BilibiliAdapter(options.fetcher ?? new HttpFetcher({ viaProxy: options.viaProxy, defaultTimeoutMs: DEFAULT_FETCH_TIMEOUT_MS }));
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(bilibiliParameters, args);
    if (!parsed.ok) {return parsed;}
    const { target, mode, limit = 10 } = parsed.data;

    const found = parseBiliTarget(target);
    if (found === null) {
      return { ok: false, error: `无法从 "${target.slice(0, 60)}" 认出 B 站目标：请给 BV 号、数字 UID，或 bilibili.com 链接` };
    }
    // 模式与目标形态冲突时单独拦：让它落到下面的兜底分支，会把这种常见误用回成一句"无法确定"，浪费一轮修复。
    if (mode === 'posts' && found.kind !== 'user') {
      return { ok: false, error: '投稿列表需要 UP 主身份：请改传数字 UID 或 space.bilibili.com 链接（视频链接取不到列表）' };
    }
    if (mode === 'video' && found.kind !== 'video') {
      return { ok: false, error: 'mode=video 需要一个 BV 号或视频链接，而给的是 UID' };
    }
    const wantPosts = mode === 'posts' || found.kind === 'user';
    const wantVideo = mode === 'video' || found.kind === 'video';

    const signal = context.signal;
    if (wantPosts && found.kind === 'user') {
      const result = await this.adapter.posts(found.mid, limit, signal);
      if (!result.ok) {return { ok: false, error: `B 站投稿列表读取失败：${result.error}` };}
      return { ok: true, data: formatPosts(found.mid, result.data) };
    }
    if (wantVideo && found.kind === 'video') {
      const result = await this.adapter.video(found.bvid, signal);
      if (!result.ok) {return { ok: false, error: `B 站视频详情读取失败：${result.error}` };}
      return { ok: true, data: formatVideo(result.data) };
    }
    return { ok: false, error: '无法确定要取什么：请检查 target 与 mode 的搭配' };
  }
}

function formatVideo(v: BiliVideo): string {
  const lines = [
    `[B站视频] ${v.title}`,
    `UP主: ${v.uploader || '未知'}（UID ${v.uploaderMid}）· 发布 ${v.publishedAt} · 时长 ${clock(v.durationSec)}`,
    `播放 ${grouped(v.views)} · 弹幕 ${grouped(v.danmaku)} · 分P ${v.parts.length || 1}`,
  ];
  if (v.parts.length > 1) {lines.push(`分P: ${v.parts.slice(0, 20).map((p, i) => `${i + 1}.${p.part}`).join(' / ')}`);}
  if (v.description !== '') {
    const desc = v.description.length > 300 ? `${v.description.slice(0, 300)}…` : v.description;
    lines.push(`简介: ${desc}`);
  }
  lines.push(`来源: https://www.bilibili.com/video/${v.bvid}/`);
  return lines.join('\n');
}

function formatPosts(mid: string, posts: readonly BiliPost[]): string {
  if (posts.length === 0) {
    return `[B站投稿] UID ${mid}：接口返回了空列表（该账号可能未公开投稿，或已开启防护）`;
  }
  const rows = posts.map((p) => `${p.publishedAt}  ${p.bvid}  ${p.title}  · ${clock(p.durationSec)} · 播放 ${grouped(p.views)}`);
  return [`[B站投稿] UID ${mid}：最新 ${posts.length} 条（新→旧）`, '', ...rows].join('\n');
}

/** 秒 → `h:mm:ss`/`m:ss`：B 站接口给的是秒，人读的是钟点。 */
function clock(sec: number): string {
  if (sec <= 0) {return '未知';}
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** 大数分组：百万级播放直接给整数读不动，借用体量格式的单位阶梯。 */
function grouped(n: number): string {
  if (n < 10_000) {return String(n);}
  if (n < 100_000_000) {return `${(n / 10_000).toFixed(1)}万`;}
  return `${(n / 100_000_000).toFixed(2)}亿`;
}
