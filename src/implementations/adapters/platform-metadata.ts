/**
 * platform-metadata.ts —— 从平台页面标记里提取可核对的结构化事实
 *
 * 只做离线解析：输入页面 HTML 与 URL，输出页面上**实际存在**的标题、作者、发布时间、
 * 播放/互动数与图片地址。不根据频道定位或账号简介推断"最高播放/最高赞那条"——
 * 那是评测里反复出错的猜测，必须留给模型去核对具体条目。
 *
 * 覆盖 YouTube、抖音、微博、B 站与通用 OpenGraph 页面；解析顺序是先平台内嵌结构
 * （如 YouTube 的 ytInitialPlayerResponse），再 OpenGraph/Twitter card，再 JSON-LD。
 */
export type PlatformKind = 'youtube' | 'douyin' | 'weibo' | 'bilibili' | 'generic';

export interface PlatformMetadata {
  readonly platform: PlatformKind;
  readonly finalUrl: string;
  readonly title?: string | undefined;
  readonly author?: string | undefined;
  readonly description?: string | undefined;
  readonly publishedAt?: string | undefined;
  readonly views?: string | undefined;
  readonly images: readonly string[];
  /** 页面出现的登录墙/风控/不可用信号，如实回报，不据此猜内容。 */
  readonly blockers: readonly string[];
}

export function detectPlatform(rawUrl: string): PlatformKind {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host === 'youtu.be' || host.endsWith('.youtube.com') || host === 'youtube.com') {return 'youtube';}
    if (host.endsWith('.douyin.com') || host === 'douyin.com' || host.endsWith('.iesdouyin.com')) {return 'douyin';}
    if (host.endsWith('.weibo.com') || host === 'weibo.com' || host.endsWith('.weibo.cn')) {return 'weibo';}
    if (host.endsWith('.bilibili.com') || host === 'bilibili.com') {return 'bilibili';}
  } catch {/* URL 已由工具层校验，这里兜底 generic */}
  return 'generic';
}

/** 提取 HTML 中的 meta 内容，属性名大小写不敏感，og:/twitter: 均覆盖。 */
function metaMap(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of html.matchAll(/<meta\s+[^>]*>/gi)) {
    const tag = match[0];
    const key = /\b(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    const value = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    if (key !== undefined && value !== undefined && value !== '') {
      out.set(key.toLowerCase(), decodeHtmlEntities(value.trim()));
    }
  }
  return out;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&nbsp;', ' ');
}

/** 从 `<script type="application/ld+json">` 里取第一个对象型结构。 */
function jsonLd(html: string): Record<string, unknown> | undefined {
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed: unknown = JSON.parse(match[1] ?? '');
      if (Array.isArray(parsed)) {
        const first = parsed.find((x): x is Record<string, unknown> => typeof x === 'object' && x !== null);
        if (first !== undefined) {return first;}
      } else if (typeof parsed === 'object' && parsed !== null) {
        return parsed as Record<string, unknown>;
      }
    } catch {/* 页面里常有非标准 JSON-LD，跳过即可 */}
  }
  return undefined;
}

/** 从赋值语句里截出完整 JSON 对象（大括号配平，忽略字符串内的括号）。 */
function extractAssignedJson(html: string, variable: string): Record<string, unknown> | undefined {
  const marker = new RegExp(`${variable}\\s*=\\s*(\\{)`, 'g');
  const hit = marker.exec(html);
  if (hit === null || hit.index === undefined) {return undefined;}
  const start = hit.index + hit[0].lastIndexOf('{');
  let depth = 0;
  let quote: string | undefined;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote !== undefined) {
      if (ch === '\\') {i += 1;} else if (ch === quote) {quote = undefined;}
      continue;
    }
    if (ch === '"' || ch === "'") {quote = ch; continue;}
    if (ch === '{') {depth += 1;}
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed: unknown = JSON.parse(html.slice(start, i + 1));
          return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined;
        } catch {return undefined;}
      }
    }
  }
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
const num = (v: unknown): string | undefined => (typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined);

function collectImages(html: string, urls: readonly (string | undefined)[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined): void => {
    if (raw === undefined) {return;}
    const text = decodeHtmlEntities(raw);
    if (!text.startsWith('http://') && !text.startsWith('https://')) {return;}
    if (seen.has(text)) {return;}
    seen.add(text);
    out.push(text);
  };
  for (const u of urls) {add(u);}
  for (const match of html.matchAll(/https?:\\?\/\\?\/[^"'\\\s<>]+\.(?:png|jpe?g|webp|gif)(?:\?[^"'\\\s<>]*)?/gi)) {
    add((match[0] ?? '').replaceAll('\\/', '/'));
  }
  return out.slice(0, 12);
}

function detectBlockers(html: string): readonly string[] {
  const out: string[] = [];
  if (/请登录|登录后查看|登录可见|扫码登录|sign in to continue|log in to continue/i.test(html)) {out.push('登录墙');}
  if (/验证码|人机验证|安全验证|verify you are human|captcha/i.test(html)) {out.push('风控/验证码');}
  if (/502 Bad Gateway|CONNECTION_RESET|连接被重置/i.test(html)) {out.push('上游 502/连接重置');}
  return out;
}

/** 解析页面，返回可核对的事实与不可核实信号。 */
export function parsePlatformMetadata(html: string, rawUrl: string): PlatformMetadata {
  const platform = detectPlatform(rawUrl);
  const metas = metaMap(html);
  const ld = jsonLd(html);
  const blockers = detectBlockers(html);
  let title = str(metas.get('og:title')) ?? str(metas.get('twitter:title')) ?? str(ld?.['headline']) ?? str(ld?.['name']);
  let author = str(metas.get('author')) ?? str(metas.get('og:site_name')) ?? str(ld?.['author']);
  let description = str(metas.get('og:description')) ?? str(metas.get('description')) ?? str(metas.get('twitter:description'));
  let publishedAt = str(metas.get('article:published_time')) ?? str(ld?.['datePublished']);
  let views: string | undefined;

  if (platform === 'youtube') {
    const player = extractAssignedJson(html, 'ytInitialPlayerResponse');
    const detail = typeof player?.['videoDetails'] === 'object' && player['videoDetails'] !== null
      ? player['videoDetails'] as Record<string, unknown> : undefined;
    title = str(detail?.['title']) ?? title;
    author = str(detail?.['author']) ?? author;
    description = str(detail?.['shortDescription']) ?? description;
    views = str(detail?.['viewCount']) ?? num(detail?.['viewCount']);
  }
  if (typeof ld?.['author'] === 'object' && ld['author'] !== null) {
    author = str((ld['author'] as Record<string, unknown>)['name']) ?? author;
  }
  if (typeof ld?.['interactionStatistic'] === 'object' && ld['interactionStatistic'] !== null) {
    const stat = ld['interactionStatistic'] as Record<string, unknown>;
    views = views ?? num(stat['userInteractionCount']);
  }

  const images = collectImages(html, [
    metas.get('og:image'), metas.get('twitter:image'),
    typeof ld?.['image'] === 'string' ? ld['image'] : undefined,
  ]);

  return {
    platform, finalUrl: rawUrl,
    ...(title !== undefined ? { title } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    ...(views !== undefined ? { views } : {}),
    images,
    blockers,
  };
}

/** 格式化成模型能直接读的文本：只列到的字段，缺的不补。 */
export function formatPlatformMetadata(meta: PlatformMetadata): string {
  const lines = [`[platform-extract/${meta.platform}] ${meta.finalUrl}`];
  if (meta.title !== undefined) {lines.push(`标题：${meta.title}`);}
  if (meta.author !== undefined) {lines.push(`作者/频道：${meta.author}`);}
  if (meta.publishedAt !== undefined) {lines.push(`发布时间：${meta.publishedAt}`);}
  if (meta.views !== undefined) {lines.push(`播放/互动数：${meta.views}`);}
  if (meta.description !== undefined) {lines.push(`简介：${meta.description.slice(0, 1000)}`);}
  if (meta.images.length > 0) {lines.push(`页面图片（${meta.images.length} 张）：${meta.images.join(' | ')}`);}
  if (meta.blockers.length > 0) {
    lines.push(`不可核实信号：${meta.blockers.join('、')}——不得用频道定位或账号简介代替题目问的具体条目。`);
  }
  return lines.join('\n');
}
