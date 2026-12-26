/**
 * site-crawl-tool.ts —— 自建整站爬取循环
 *
 * 与云端整站爬取的分工是"省事与掌控"之别：云端那条把发现、去重、清洗都托管出去，
 * 省额度也省代码；这里把发现、去重、礼貌、抓取、抽取整个循环跑在本地，适合没有外购
 * 服务、或需要精细控制请求头的场合，也适合把爬虫原理摊开看。
 *
 * 循环骨架是一个先进先出的待爬队列加一个已访问集合。判断"这页见过没有"之前先规范化
 * 地址：把锚点和常见跟踪参数剥掉，否则同一张页面换个写法就会被当成新页反复抓。深度、
 * 广度、总数三条限幅共同收束规模，防止顺着链接无限扩散。
 *
 * 礼貌是硬约束：遵守模式下逐页查站点规则，同域两次请求之间留出间隔，站点若要求更长
 * 则从其要求。队列与集合都是每次执行的局部量，工具实例跨调用不攒状态。
 */
import { z } from 'zod';
import * as cheerio from 'cheerio';
import type { JSONSchema, RobotsPolicyMode, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { truncateText } from '../../../utils/truncate.js';
import { parseToolArgs } from '../support/tool-args.js';
import { MAX_TEXT_BODY, discardBody, readCappedText } from '../support/safe-body.js';
import { extractReadableText } from './fetch-tool.js';
import { deadlineSignal, safeFetch, type SafeFetchOptions } from '../support/safe-fetch.js';
import { SiteSession } from '../support/site-session.js';
import { AGENT_UA, RobotsCache } from '../support/robots.js';
import { isCacheableContentType, ResponseCache } from '../../cache/index.js';
import { sleep } from '../../../utils/sleep.js';

export const siteCrawlParameters = z.object({
  url: z.string().describe('起始页绝对 http(s) URL'),
  max_depth: z.number().int().min(1).max(3).default(1).optional()
    .describe('链接跟随深度（起始页=0 层）；1 表示起始页+它直链的页面，默认 1'),
  max_breadth: z.number().int().min(1).max(30).default(10).optional()
    .describe('每页最多跟进的链接数，默认 10'),
  limit: z.number().int().min(1).max(60).default(20).optional()
    .describe('本次最多抓取页面总数（硬上限，防失控），默认 20'),
  same_origin: z.boolean().default(true).optional().describe('是否只爬同源，默认 true'),
  select_paths: z.array(z.string().max(200)).max(20).optional().describe('只抓路径匹配这些正则的页面，如 ["/docs/.*"]'),
  exclude_paths: z.array(z.string().max(200)).max(20).optional().describe('跳过路径匹配这些正则的页面'),
  max_chars: z.number().int().min(0).max(20_000).default(3_000).optional()
    .describe('每页正文最多返回字符数（总 token 由页数×此值约束），默认 3000'),
  delay_ms: z.number().int().min(0).max(5_000).default(300).optional()
    .describe('同域请求最小间隔（毫秒），默认 300'),
  match: z.string().min(1).max(200).optional()
    .describe('只回传正文中匹配该正则的行（每页给出命中条数）：跨页统计、日期/编号抽取用它，'
      + '不必把整页正文灌进窗口'),
  url_template: z.string().min(4).max(500).optional()
    .describe('分页 URL 模板：用 {page} 作页码占位符，如 https://x/list_{page}.htm；'
      + '与 page_range 配套，直接按推算页码入队，适合脚本生成、链接不在 DOM 里的分页'),
  page_range: z.object({
    from: z.number().int().min(0),
    to: z.number().int().min(0),
    step: z.number().int().min(1).max(100).default(1).optional(),
  }).optional().describe('与 url_template 配套的页码区间（含端点）；受 limit 总页数上限约束'),
});

export type SiteCrawlToolArgs = z.infer<typeof siteCrawlParameters>;

export interface SiteCrawlToolOptions {
  /** 整次爬取的总时限；内部称为 budgetMs，与单跳网络请求的 timeoutMs 区分。 */
  readonly timeoutMs?: number;
  readonly robotsDefault: RobotsPolicyMode; // 与 config crawl.robots 对齐（装配层注入）
  readonly allowPrivate?: boolean;   // 仅供测试/内网演示
  readonly viaProxy: boolean;        // 装配层注入：已知走代理，SSRF 只按字面量判（见 private-ip）
  readonly session: SiteSession;     // 站点浏览态（装配层按 crawl.session 注入）：同域逐页带 Referer 与游客 cookie
  readonly fetchImpl?: typeof fetch;
  readonly cache?: ResponseCache;    // 逐页正文写入本地缓存（装配层注入）：被窗口折叠后模型可单页重取，零网络
  readonly maxInjectChars?: number;  // 单次调用回喂的正文总量上限；测试用小值验证压缩
}

/** 整次爬取的缺省时间预算（毫秒）：单次调用截止 = 本预算 + 收尾余量。 */
const DEFAULT_BUDGET_MS = 120_000;

/** 单次调用回喂的正文总量上限：爬取的意义在于覆盖面，覆盖面靠倾倒正文换不来。 */
const MAX_CRAWL_INJECT = 30_000;
/** 有 match 时每页最多显示几行：再多就把"筛选"变回"倾倒"。 */
const MAX_MATCH_LINES = 20;
/** 命中行超过此长度就拆成窗口片段：列表/详情页常把整段正文挤成一行，整行回吐既长又难读。 */
const MATCH_WINDOW_LINE = 500;
/** 拆窗口时命中点前后各留多少字：够看"这条讲什么"，又不至于变成整段倾泄。 */
const MATCH_WINDOW_PAD = 100;
/** 每页显示下限：低于此值整页只剩半句话，不如让模型收页数。 */
const MIN_PAGE_INJECT = 300;
/** 跟踪参数前缀：与页面内容无关，剥掉让同一页收敛为一个键。 */
const TRACKING_PARAMS = /^(utm_|spm|scm|_ga$|gs_l|fbclid|gclid)/;

/** URL 规范化：协议/主机小写、去 fragment、去跟踪参数。解析失败返回 null。 */
export function normalizeUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {return null;}
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) {u.searchParams.delete(key);}
    }
    u.hostname = u.hostname.toLowerCase();
    return u.toString();
  } catch {return null;}
}

interface QueueItem { readonly url: string; readonly depth: number; readonly template?: boolean | undefined }

export class SiteCrawlTool implements Tool {
  readonly name = 'site-crawl';
  readonly description =
    '本地整站爬取循环：从起始 URL 起按深度/广度限幅抓页（自动去重、同域限速、可配路径过滤，'
    + 'respect 时遵守 robots）。跨页计数/抽取请配 match 只回命中行；不传则每页截断返回正文。'
    + '列表统计题型：先用 web-fetch 读页脚的总记录数/每页条数/当前页，推算页码范围后用 select_paths'
    + '（如列表页的路径正则）+ match 一次批量取回全部命中页，limit 覆盖推算页数；分页链接不在 DOM 里时'
    + '用 url_template + page_range 直接按页码取回；不要逐页 render 探索。'
    + '各页已写进本地缓存，之后可用 web-fetch 的 find 精确重取单页。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(siteCrawlParameters);

  /** 整轮爬取的时间预算（单次 execute 的挂钟截止 = 本预算 + 收尾余量）。 */
  private readonly budgetMs: number;
  readonly timeoutMs: number;
  private readonly robotsDefault: RobotsPolicyMode;
  /** 每次 safeFetch 的共用参数（网络实现、私址/代理口径、站点浏览态）：成组传向同一目标，只持这一份。 */
  private readonly fetchOptions: SafeFetchOptions;
  private readonly session: SiteSession;
  private readonly robots: RobotsCache;
  private readonly cache: ResponseCache | undefined;
  private readonly maxInjectChars: number;

  constructor(options: SiteCrawlToolOptions) {
    this.budgetMs = options.timeoutMs ?? DEFAULT_BUDGET_MS;
    this.timeoutMs = this.budgetMs + 60_000;   // 留收尾与回喂余量，让预算自己先说话
    this.robotsDefault = options.robotsDefault;
    const doFetch = options.fetchImpl ?? fetch;
    const allowPrivate = options.allowPrivate ?? false;
    this.fetchOptions = { fetchImpl: doFetch, allowPrivate, viaProxy: options.viaProxy, session: options.session };
    this.session = options.session;
    this.robots = new RobotsCache({ fetchImpl: doFetch, allowPrivate, viaProxy: options.viaProxy });
    this.cache = options.cache;
    this.maxInjectChars = options.maxInjectChars ?? MAX_CRAWL_INJECT;
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(siteCrawlParameters, args);
    if (!parsed.ok) {return parsed;}
    const { url, max_depth = 1, max_breadth = 10, limit = 20, same_origin = true,
      select_paths, exclude_paths, max_chars = 3_000, delay_ms = 300, match, url_template, page_range } = parsed.data;

    if ((url_template === undefined) !== (page_range === undefined)) {
      return { ok: false, error: 'Invalid arguments: url_template 与 page_range 必须同时提供' };
    }
    if (url_template !== undefined && !url_template.includes('{page}')) {
      return { ok: false, error: 'Invalid arguments: url_template 必须包含 {page} 占位符' };
    }
    if (page_range !== undefined && page_range.to < page_range.from) {
      return { ok: false, error: 'Invalid arguments: page_range.to 不能小于 from' };
    }
    const start = normalizeUrl(url);
    if (start === null) {return { ok: false, error: 'Invalid arguments: url 必须是绝对 http(s) URL' };}
    const origin = new URL(start).origin;
    // 正则是模型写的字符串，非法模式会当场抛穿 execute。契约要求预期内的失败走 ok:false 回喂，
    // 让模型看清"哪一条、为什么"再改；抛异常会被循环记成 bug，模型只拿到一句异常文本。
    const compile = (patterns: readonly string[] | undefined, field: string): RegExp[] | string => {
      const out: RegExp[] = [];
      for (const pattern of patterns ?? []) {
        try {out.push(new RegExp(pattern));}
        catch {return `Invalid arguments: ${field} 含非法正则 "${pattern.slice(0, 60)}"`;}
      }
      return out;
    };
    const selectorResult = compile(select_paths, 'select_paths');
    if (typeof selectorResult === 'string') {return { ok: false, error: selectorResult };}
    const excluderResult = compile(exclude_paths, 'exclude_paths');
    if (typeof excluderResult === 'string') {return { ok: false, error: excluderResult };}
    const selectors = selectorResult;
    const excluders = excluderResult;
    // match 同样是模型写的正则：非法模式当场回喂，不抛穿 execute。
    let matcher: RegExp | undefined;
    if (match !== undefined) {
      try {matcher = new RegExp(match);}
      catch {return { ok: false, error: `Invalid arguments: match 不是合法正则 "${match.slice(0, 60)}"` };}
    }

    // robots 预检起始页：禁入则整轮不启动（礼貌检查在任何抓取之前）。
    if (this.robotsDefault === 'respect') {
      const startPolicy = await this.robots.policy(origin);
      const su = new URL(start);
      if (!startPolicy.allowed(su.pathname + su.search)) {
        return { ok: false, error: `起始页被 robots.txt 禁止：${start}` };
      }
    }

    // 内部预算与运行级截止取更早者。被编排层 race 放弃等于丢掉已抓到的每一页，
    // 在截止前留出余量自行收轮，以便交回已获取的部分结果。
    const internalEnd = Date.now() + this.budgetMs;
    const capEnd = context.deadlineAtMs === undefined ? Number.POSITIVE_INFINITY : context.deadlineAtMs - 250;
    const deadline = Math.min(internalEnd, capEnd);
    const capLimited = capEnd < internalEnd;
    const frontier: QueueItem[] = [{ url: start, depth: 0 }];
    const visited = new Set<string>([start]);
    // 模板页码直接入队：脚本生成的分页链接不在 DOM 里，只能靠推算页码批量取回。
    if (url_template !== undefined && page_range !== undefined) {
      const step = page_range.step ?? 1;
      for (let p = page_range.from; p <= page_range.to; p += step) {
        const built = normalizeUrl(url_template.replaceAll('{page}', String(p)));
        if (built === null || visited.has(built)) {continue;}
        if (new URL(built).origin !== origin) {continue;} // 模板跨站即拒绝，不扩展信任边界
        visited.add(built);
        frontier.push({ url: built, depth: 0, template: true });
      }
    }
    const lastHitAt = new Map<string, number>();
    /** origin → robots 策略的本轮缓存（与跨调用不同，故是局部量）。 */
    const policyOf = new Map<string, Promise<{ allowed(p: string): boolean; crawlDelaySec?: number }>>();
    const getPolicy = (o: string) => {
      let hit = policyOf.get(o);
      if (hit === undefined) {
        hit = this.robots.policy(o);
        policyOf.set(o, hit);
      }
      return hit;
    };
    const pages: Array<{ url: string; depth: number; body: string }> = [];
    let skipped = 0; let refused = 0; let failed = 0; let pacingStop = false;

    while (frontier.length > 0 && pages.length < limit && Date.now() < deadline) {
      const item = frontier.shift();
      if (item === undefined) {break;}
      const itemOrigin = new URL(item.url).origin;
      if (item.depth > 0 || item.template === true) {
        const pacePolicy = this.robotsDefault === 'respect' ? await getPolicy(itemOrigin) : undefined;
        // 节流基线取本轮记录与浏览态记录中较晚者；后者跨调用存活，保证连续多轮抓取仍遵守站点间隔。
        const remembered = this.session.lastHitAt(item.url);
        if (remembered !== undefined && remembered > (lastHitAt.get(itemOrigin) ?? 0)) {lastHitAt.set(itemOrigin, remembered);}
        const delayMs = Math.max(delay_ms, (pacePolicy?.crawlDelaySec ?? 0) * 1_000);
        const wait = (lastHitAt.get(itemOrigin) ?? 0) + delayMs - Date.now();
        // 站点要求的间隔可能比剩余预算还长（Crawl-delay 是站点写的数，无界）：等齐会破
        // 自声明挂钟，跳过等待又偷越礼貌——收轮是唯一同时守住两头的答案，且在摘要里如实说明。
        if (wait > deadline - Date.now()) {
          // 收轮前把本页放回队列：它还没被消费，既不在"实抓"也不在"失败"，
          // 不回填的话摘要的"队列剩余"会少算一页，审计与续跑对不上账。
          frontier.unshift(item);
          pacingStop = true; break;
        }
        if (wait > 0) {await sleep(wait, context.signal);}
      }

      let response: Response;
      try {
        // 逐跳 SSRF + 协议白名单由 safeFetch 把关。
        response = await safeFetch(item.url, {
          method: 'GET',
          headers: { 'User-Agent': AGENT_UA, Accept: 'text/html' },
          // 单跳下限与收轮余量同源：下限须小于收轮余量，否则最后一跳会跨过运行级截止，
        // 工具来不及交回部分结果就被编排层放弃。
        signal: deadlineSignal(Math.min(30_000, Math.max(250, deadline - Date.now())), context.signal),
        }, this.fetchOptions);
        lastHitAt.set(new URL(item.url).origin, Date.now());
      } catch (error: unknown) {
        failed += 1;
        continue; // 单页失败不终止整轮（错误面在摘要行汇报）
      }
      if (!response.ok) {
        await discardBody(response);
        failed += 1;
        continue;
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('html') && !contentType.includes('text')) {
        await discardBody(response);   // 跳页不等于丢连接：这里是整轮里最常走的一支
        skipped += 1;
        continue;
      }

      const pageRead = await readCappedText(response, MAX_TEXT_BODY);
      if (!pageRead.ok) {skipped += 1; continue;} // 单页超闸门：跳这页，不终止整轮
      const html = pageRead.text;
      // 重定向基准：response.url 是逐跳跟随后的终点（stub 构造的响应 url 为空串，退回请求 URL）；
      // 相对链接若仍按原请求 URL 解析，301 到新主机后会把链接拼在旧域下。
      const finalUrl = response.url !== '' ? response.url : item.url;
      const $ = cheerio.load(html);
      const body = extractReadableText(html);
      pages.push({ url: finalUrl, depth: item.depth, body });
      // 顺手入缓存（键与 web-fetch 无自定义头时完全一致）：本页结果日后被窗口折叠，
      // 模型用 web-fetch 重取同一 URL 即本地命中，爬取产物可供后续复用。
      if (this.cache !== undefined && isCacheableContentType(contentType)) {
        await this.cache.set(ResponseCache.key('web-fetch', [finalUrl, '']), finalUrl, body);
      }

      // robots 子链接检查在入队前：禁入路径根本不请求（比抓完再丢更礼貌）。
      if (item.depth < max_depth && item.template !== true) {
        let enqueued = 0; // max_breadth 语义：本页**实际跟进**的链接数，非页内链接总数
        for (const href of expandableLinks($, finalUrl)) {
          if (enqueued >= max_breadth) {break;}
          const norm = normalizeUrl(href);
          if (norm === null || visited.has(norm)) {continue;}
          const target = new URL(norm);
          if (same_origin && target.origin !== origin) {continue;}
          const path = target.pathname + target.search;
          if (selectors.length > 0 && !selectors.some((re) => re.test(path))) {continue;}
          if (excluders.some((re) => re.test(path))) {continue;}
          if (this.robotsDefault === 'respect' && !(await getPolicy(target.origin)).allowed(path)) {refused += 1; continue;}
          visited.add(norm);
          frontier.push({ url: norm, depth: item.depth + 1 });
          enqueued += 1;
        }
      }
    }

    // 页数 × 每页字符可以乘出几十万字（limit 60 × max_chars 20000 = 120 万），而"总量由模型自己
    // 负责"在实践中不成立：它会先按上限要满。这里按页数均摊一个总上限，压不下去就在摘要里说明。
    const perPage = pages.length > 0
      ? Math.max(MIN_PAGE_INJECT, Math.floor(this.maxInjectChars / pages.length))
      : max_chars;
    const showChars = Math.min(max_chars, perPage);
    const lines = [`本地爬取 "${start}"（depth≤${max_depth}, breadth≤${max_breadth}, limit=${limit}）`
      + `实抓 ${pages.length} 页：`];
    let matchedPages = 0;
    for (const [index, page] of pages.entries()) {
      lines.push('', `===== [${index + 1}] (d${page.depth}) ${page.url} =====`);
      if (matcher === undefined) {lines.push(truncateText(page.body, showChars, '本页已截断')); continue;}
      // 命中行按页给出条数：模型要的是"哪些页有、有几条"，不是整页正文。
      const hits = page.body.split('\n').filter((line) => line.trim() !== '' && matcher.test(line));
      if (hits.length === 0) {lines.push('（本页无命中行）'); continue;}
      matchedPages += 1;
      // 命中行常是单行连续文本（列表/详情页把整段正文挤成一行）：整行回吐既超长又难读，
      // 而按行过滤会让模型以为"没命中"。此处把过长命中行拆成"命中点前后各留一个窗口"的片段，
      // 让单行大页面也能给出有上下文的命中，而不是整行倾泄或误报无命中。
      const windows = hits.flatMap((line) => (line.length > MATCH_WINDOW_LINE ? matchWindows(line, matcher) : [line]));
      lines.push(...windows.slice(0, MAX_MATCH_LINES));
      if (windows.length > MAX_MATCH_LINES) {lines.push(`（本页另有 ${windows.length - MAX_MATCH_LINES} 条命中未显示）`);}
    }
    const timedOut = Date.now() >= deadline && frontier.length > 0;
    lines.push('', `—— 摘要：去重/重复 ${skipped}，robots 禁入 ${refused}，失败 ${failed}，`
      + (matcher !== undefined ? `命中页 ${matchedPages}/${pages.length}（每页最多显示 ${MAX_MATCH_LINES} 行），` : '')
      + (showChars < max_chars ? `每页显示已压到 ${showChars} 字（受单次注入总量 ${this.maxInjectChars} 约束），` : '')
      + `队列剩余 ${frontier.length}${timedOut ? (capLimited ? '（受本轮时限截停，已抓页面照实返回）' : '（超时截停）') : pacingStop ? '（站点要求的间隔长于剩余预算，先收轮）' : ''}。`
      + (frontier.length > 0 && !timedOut && !pacingStop ? '已达页数上限。' : ''));
    return { ok: true, data: lines.join('\n') };
  }
}

/**
 * 把一条过长命中行拆成“命中点前后各留一段”的片段：
 * 列表/详情页常把整段正文挤成一行，整行回吐既超长又难读。
 * 无命中时回落整行（调用方已确保该行命中过正则）。
 */
function matchWindows(line: string, matcher: RegExp): string[] {
  const flags = matcher.flags.includes('g') ? matcher.flags : `${matcher.flags}g`;
  const global = new RegExp(matcher.source, flags);
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = global.exec(line)) !== null) {
    const start = Math.max(0, m.index - MATCH_WINDOW_PAD);
    const end = Math.min(line.length, m.index + m[0].length + MATCH_WINDOW_PAD);
    const snippet = `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
    if (out[out.length - 1] !== snippet) {out.push(snippet);}
    if (out.length >= MAX_MATCH_LINES) {break;}
    if (m[0].length === 0) {global.lastIndex += 1;} // 空匹配防死循环
  }
  return out.length > 0 ? out : [line.slice(0, MATCH_WINDOW_LINE + 2 * MATCH_WINDOW_PAD)];
}

/** 取页面内全部 <a href> 的绝对化 URL（跳过非 http 协议与下载类扩展）。 */
function expandableLinks($: cheerio.CheerioAPI, baseUrl: string): string[] {
  const out: string[] = [];
  $('a[href]').each((_i, el) => {
    const href = $(el).attr('href');
    if (href === undefined || href === '') {return;}
    if (/^(mailto:|javascript:|tel:)/i.test(href)) {return;}
    if (/\.(pdf|zip|png|jpe?g|gif|mp[34]|webm|mov|avi|docx?|xlsx?|pptx?)$/i.test(href)) {return;}
    try {out.push(new URL(href, baseUrl).toString());} catch {/* 相对坏链跳过 */}
  });
  return out;
}
