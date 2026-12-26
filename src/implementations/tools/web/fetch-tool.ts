/**
 * fetch-tool.ts —— 网页与 API 抓取
 *
 * 按 URL 发请求，把响应清洗成纯文本回喂。网络侧的安全与体积控制都不在这里重写：
 * 协议、地址与逐跳重定向归 safeFetch，读进内存的体积归 safe-body。正文提取后仍会
 * 超长截断，但那只控制 token——存储与闸门发生在截断之前。
 *
 * 礼貌策略由装配层注入的 robots 开关决定：respect 时路径禁入即拒，同域按站要求的
 * 间隔节流，拉不到规则文件则放行。缓存命中与再验证的语义见 cache 模块。
 */
import { Readability } from '@mozilla/readability';
import { load } from 'cheerio';
import { parseHTML } from 'linkedom';
import { z } from 'zod';
import type { JSONSchema, RobotsPolicyMode, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { cleanHtml } from './html-cleaner.js';
import { extractRelevant } from './relevant-excerpt.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { truncateText } from '../../../utils/truncate.js';
import { parseToolArgs } from '../support/tool-args.js';
import { CallBudget } from '../support/call-budget.js';
import { proxyHint } from '../../../utils/net-error.js';
import { FetchPolicyError, deadlineSignal, safeFetch, type SafeFetchOptions } from '../support/safe-fetch.js';
import { SiteSession } from '../support/site-session.js';
import { MAX_ERROR_DETAIL, MAX_TEXT_BODY, discardBody, readCappedText } from '../support/safe-body.js';
import { AGENT_UA, DEFAULT_ROBOTS_FETCH_MS, RobotsCache } from '../support/robots.js';
import { sleep } from '../../../utils/sleep.js';
import { aborted } from '../../../utils/abort.js';
import type { SearchRouter } from './search/search-router.js';
import { isCacheableContentType, ResponseCache } from '../../cache/response-cache.js';
import { readFile } from 'node:fs/promises';
import { resolveWithin, safeRelativeFilename } from '../support/path-safety.js';
import { parseNetscapeCookies } from '../../../utils/cookies.js';
import { projectRoot } from '../../../utils/project-root.js';

/** 参数 schema：url 必填，其余可选带默认。 */
export const fetchParameters = z.object({
  url: z.string().describe('待抓取的绝对 http(s) URL'),
  method: z.enum(['GET', 'HEAD']).describe('HTTP 方法；默认为 GET').optional(),
  headers: z.record(z.string(), z.string()).describe('额外的请求头，如 {"Accept": "text/html"}').optional(),
  /**
   * 最大读取字符数，超出截断并标注；0 表示不截断。默认 8 千，单次上界 3 万。
   * 上界写在 schema（而非藏在运行时代码）是为了让边界出现在模型看得见的声明里；
   * 也与 site-crawl 的单次注入总量上限同量，两个网页工具只有一个体积口径。
   */
  max_chars: z.number().int().min(0).max(30_000).default(8_000).optional()
    .describe('返回正文的最大字符数（默认 8000，0=不截断）；缓存里是全量，加大或翻页都不重发网络'),
  /** 读取窗口起点：跳过提取后正文的前 N 字符（翻页用）。只影响返回，不影响缓存内容（存全量）。 */
  offset: z.number().int().min(0).default(0).optional()
    .describe('从正文第 N 个字符开始（0=从头）；与 find 合用表示"从第 N 字符起找"，不影响本地缓存'),
  /** 定位窗口：在正文里找这段文字，返回命中处附近的窗口并标注位置（空白与大小写宽容）。 */
  find: z.string().min(1).max(200).optional()
    .describe('要找的原话或关键词（词间允许标点与换行，不分大小写），直接返回命中处附近的正文'
      + '与命中位置（第几字符、共几处）。在长页里定位一条事实用它，不要用 offset 一点点挪着重取'),
  /** 摘录模式：按关键词只回相关句子，省 token；缺省不用，走上面的全文窗口。 */
  focus: z.string().min(1).max(200).optional()
    .describe('只要与这些关键词相关的句子（最多 1200 字符）；适合明确知道要找什么的长页。'
      + '需要原文上下文或精确位置时用 find / offset，不用 focus'),
  /** 可重试的 HTTP 状态码列表；空数组显式关闭状态码重试。 */
  retry_on: z.array(z.number().int().min(100).max(599)).max(10).optional()
    .describe('可重试的状态码列表（默认对 429/503 退避一次，空数组不重试），常见值 [429,502,503,504]'),
  /** 是否允许命中本地缓存（默认 true）；要拿最新内容传 false。 */
  use_cache: z.boolean().default(true).optional(),
  /**
   * 登录态文件（Netscape cookies.txt 相对路径）：访问需登录的页面或 JSON 接口时带上。
   * 缺省取 config crawl.cookiesPath。cookie 值只进请求头，不回喂模型窗口。
   */
  cookies: safeRelativeFilename('Netscape 格式 cookies.txt 的相对路径（登录态注入，如 "input/cookies.txt"）')
    .optional(),
});

export type FetchToolArgs = z.infer<typeof fetchParameters>;

export interface FetchToolOptions {
  /** 单次请求的超时；缺省取构造函数的默认值。 */
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch; // 测试可注入 mock
  readonly maxRetries?: number;      // 最大重试次数，默认 1
  readonly retryDelayMs?: number;    // 初始退避间隔，默认 1000
  readonly robotsDefault: RobotsPolicyMode; // 礼貌策略（装配层由 config crawl.robots 注入）
  readonly allowPrivate?: boolean;   // 仅供测试本地服务器；对外装配不开放
  readonly viaProxy: boolean;        // 装配层注入：已知走代理，SSRF 只按字面量判，不被污染的 DNS 误杀（见 private-ip）
  readonly session: SiteSession;     // 站点浏览态（cookie jar / Referer 链 / 访客预热）；装配层按 crawl.session 注入
  readonly cache?: ResponseCache;    // 文本响应磁盘缓存（装配层注入；未开启则不传）
  readonly maxBodyBytes?: number;    // 响应体体积闸门，默认 MAX_TEXT_BODY；测试用小值验证拒读路径
  /**
   * 检索路由（与 web-search 共用同一实例）：抓取成功时把功劳记给当初给出该 URL 的
   * 那家后端，使后端排序按"给出的链接真的取得到内容"而非"返回了非空结果"来定。
   */
  readonly router?: SearchRouter;
  /**
   * 真实抓取次数上限（0=不限）；由装配层按运行作用域注入（bench 题内配额，日常为 0）。
   * 只计真正发起网络请求的抓取；本地缓存命中不烧额度，不计数。
   * 探查型调用（预热、robots.txt）也不计——它们不是模型为满足题目而做的决策。
   */
  readonly maxCalls: number;
  /** config crawl.cookiesPath：cookies 参数缺省时的登录态文件（相对 root）；cookie 值只进请求头。 */
  readonly defaultCookiesFile?: string;
  /** cookies 文件的解析根，默认项目根；装配层可按配置注入。 */
  readonly root?: string;
}

/** 单次 HTTP 请求的缺省超时（毫秒）：重试链里的一跳。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** 缺省重试次数：429/503 这类瞬态失败退避一次。 */
const DEFAULT_MAX_RETRIES = 1;
/** 缺省初始退避间隔（毫秒）：随尝试次数线性增长。 */
const DEFAULT_RETRY_DELAY_MS = 1_000;

/** 站点 Crawl-delay 的等待上限：等不起就如实拒绝——睡穿挂钟顶会让自声明说谎，跳过等待是偷越礼貌。 */
const MAX_CRAWL_DELAY_WAIT_MS = 20_000;
/** 链外杂项余量：缓存磁盘读写、正文闸门复读、预热的 discardBody。 */
const CHAIN_MARGIN_MS = 15_000;
/** 命中数只报到这个上限：定位用不着知道一处还是三百处，逐处数反而白扫全文。 */
const MATCH_REPORT_CAP = 20;

/**
 * 同一 URL 连续失败登记的 TTL。REPL 长会话里一次瞬时失败不该把该 URL 永远拦下；
 * 限时评测单题撑不过这个窗口，等效于题内全程有效。
 */
const FAILURE_MEMO_TTL_MS = 120_000;
/** 同一 URL 连续失败达此次数后，后续调用直接短路而不发网络请求。 */
const FAILURE_BLOCK_THRESHOLD = 2;
/** 登记簿上限：超出逐出最旧条目，长跑会话不致无界增长。 */
const FAILURE_MEMO_CAP = 400;

/**
 * 仅凭 content-type 就能断定是二进制的类型前缀：这些 body 读成文本只会得到乱码。
 * application/octet-stream 不在此列——不少 API 用它装 JSON，误杀代价比乱码更大。
 */
const BINARY_CONTENT_TYPE_PREFIXES: readonly string[] = [
  'image/', 'video/', 'audio/', 'font/',
  'application/pdf', 'application/zip', 'application/gzip',
  'application/x-7z-compressed', 'application/x-tar',
];

/**
 * 二进制判定：content-type 明说（decodedText 传 undefined 走这层），或解码后的正文露出
 * 二进制指纹。魔数只认 ASCII 稳定序列（%PDF、GIF8、RIFF…WEBP、PK\u0003\u0004）——
 * PNG/JPEG 的魔数含非 ASCII 字节，有损解码后只剩替换字符，认不出原形，由替换字符
 * 密度兜底：文本里不该有成片的 \uFFFD 与控制字符。返回类型标签，供指引文案区分处置。
 */
export function classifyBinaryBody(contentType: string, decodedText: string | undefined): string | undefined {
  const lower = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  for (const prefix of BINARY_CONTENT_TYPE_PREFIXES) {
    if (lower.startsWith(prefix)) {return lower;}
  }
  if (decodedText === undefined) {return undefined;}
  const head = decodedText.slice(0, 512);
  if (head.startsWith('%PDF')) {return 'application/pdf';}
  if (head.startsWith('GIF8')) {return 'image/gif';}
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') {return 'image/webp';}
  if (head.startsWith('PK\u0003\u0004')) {return 'application/zip';}
  const chars = [...head];
  let suspect = 0;
  for (const ch of chars) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0xFFFD || (code < 0x20 && code !== 0x09 && code !== 0x0A && code !== 0x0D)) {suspect += 1;}
  }
  if (chars.length > 0 && suspect / chars.length > 0.05) {return lower === '' ? 'application/octet-stream' : lower;}
  return undefined;
}

/** content-length 头 → 字节数（缺失或非法即 undefined，指引文案里就不报尺寸）。 */
function byteSizeOf(header: string | null): number | undefined {
  const n = Number(header ?? '');
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function formatByteCount(bytes: number): string {
  if (bytes < 1024) {return `${bytes} B`;}
  if (bytes < 1024 * 1024) {return `${(bytes / 1024).toFixed(1)} KB`;}
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 二进制指引：说清它是什么、多大、下一步该走哪条路——模型对着乱码时的唯一出口。 */
export function binaryNotice(kind: string, byteSize: number | undefined): string {
  const size = byteSize !== undefined && Number.isFinite(byteSize) ? `，${formatByteCount(byteSize)}` : '';
  if (kind.startsWith('application/pdf')) {
    return `该响应是 PDF 二进制${size}，web-fetch 不解析 PDF 正文，读成文本只是乱码。`
      + '需要正文：先用 file-download 下载到本地，再用 document-read 读取；只需要某个事实：改找载有该事实的网页或检索摘要。';
  }
  if (kind.startsWith('image/')) {
    return `该响应是图片二进制（${kind}${size}）。先用 file-download 下载到本地，再用 image-view 让模型直接看图；不支持视觉的后端请用已载有该信息的网页文本来源。`;
  }
  return `该响应是二进制内容（${kind}${size}），不是可读文本；不要重试或猜测其内容，请改用文本来源。`;
}

export class FetchTool implements Tool {
  readonly name = 'web-fetch';
  // 纯只读：同轮相邻调用可并行执行（AgentLoop 按本声明分组，结果按调用序写回）。
  readonly concurrency = 'parallel' as const;
  readonly description = '抓取单个网页或 API 端点；网页自动提取正文，其余按纯文本返回，以控制 token 消耗。'
    + '默认只回前 8000 字符：在长页里找一条事实请传 find，只要相关句子省 token 请传 focus，读后文传 offset'
    + '（全量已进本地缓存，重取零网络）。整站或多页用 web-crawl（云端）/ site-crawl（本地）。';

  readonly parameters: JSONSchema = zodSchemaToToolParameters(fetchParameters);

  readonly timeoutMs: number;          // 单次 execute 挂钟截止（Tool 契约）：覆盖重试链总长
  readonly requestTimeoutMs: number;   // 单 HTTP 请求超时（装配项 timeoutMs）：重试链里的一跳
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly robotsDefault: RobotsPolicyMode;
  /** 每次 safeFetch 的共用参数（网络实现、私址/代理口径、站点浏览态）：成组传向同一目标，只持这一份。 */
  private readonly fetchOptions: SafeFetchOptions;
  private readonly session: SiteSession;
  private readonly robots: RobotsCache;
  private readonly cache: ResponseCache | undefined;
  private readonly maxBodyBytes: number;
  private readonly router: SearchRouter | undefined;
  private readonly budget: CallBudget;
  /** 登录态文件缺省路径（相对 root）与解析根：cookies 参数未传时用。 */
  private readonly defaultCookiesFile: string | undefined;
  private readonly root: string;
  /** origin → 下次允许请求的时刻（Crawl-delay 节流；实例常驻登记簿，跨调用生效）。 */
  private readonly nextAllowedAt = new Map<string, number>();
  /** url → 连续失败登记（熔断依据；实例常驻登记簿，跨调用生效，同 nextAllowedAt 一档）。 */
  private readonly recentFailures = new Map<string, { count: number; lastError: string; at: number }>();

  constructor(options: FetchToolOptions) {
    this.requestTimeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const doFetch = options.fetchImpl ?? fetch;
    const allowPrivate = options.allowPrivate ?? false;
    this.fetchOptions = { fetchImpl: doFetch, allowPrivate, viaProxy: options.viaProxy, session: options.session };
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    // 整链截止必须覆盖**实际最坏链**，否则编排层的 race 会在链子中途把工具误杀。
    // 请求跳数 = maxRetries + 3：预热那一跳不占重试额度；且触发预热的初请本身也可能是
    // 慢站答到接近超时才回墙（快慢无法预知，按满时长计）；预热后原请求仍要把 maxRetries 跑完。
    // 退避是三角和（1s+2s+…）；链子开跑前还有 robots.txt 冷拉一跳与站点要求的礼貌等待。
    this.timeoutMs = this.requestTimeoutMs * (this.maxRetries + 3)
      + this.retryDelayMs * (this.maxRetries * (this.maxRetries + 1) / 2)
      + DEFAULT_ROBOTS_FETCH_MS + MAX_CRAWL_DELAY_WAIT_MS * (1 + this.maxRetries) + CHAIN_MARGIN_MS;
    this.robotsDefault = options.robotsDefault;
    this.session = options.session;
    this.robots = new RobotsCache({ fetchImpl: doFetch, allowPrivate, viaProxy: options.viaProxy });
    this.cache = options.cache;
    this.maxBodyBytes = options.maxBodyBytes ?? MAX_TEXT_BODY;
    this.router = options.router;
    this.budget = new CallBudget({
      limit: options.maxCalls,
      action: '网页抓取',
      advice: '基于已取得的证据作答，或改走检索找另一个来源',
    });
    this.defaultCookiesFile = options.defaultCookiesFile;
    this.root = options.root ?? projectRoot();
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    // 参数自校验（模型给的参数不可信）。
    const parsed = parseToolArgs(fetchParameters, args);
    if (!parsed.ok) {return parsed;}

    const { url, method = 'GET', headers, max_chars = 8_000, offset = 0, find, focus, retry_on, use_cache = true, cookies } = parsed.data;
    // 全空白的 find 会被编成"处处命中"的正则，把开头当成命中位置——宁可拒了让模型改写。
    if (find !== undefined && find.trim() === '') {return { ok: false, error: 'Invalid arguments: find 不能只含空白', errorKind: 'invalid-args' };}

    // 登录态：显式 cookies 参数 > config 默认；文件读不到时显式参数报错、默认静默匿名。
    // cookie 值只合成进请求头，绝不回喂模型窗口（凭据不外泄）。
    // 按目标主机过滤 cookie 域：文件里可能混着多个站的 cookie，全部发出去就是跨站泄露。
    let cookieHeader: string | undefined;
    let cookieIdentity = '';  // 进入缓存键的身份标记（匿名为空串）；hash 后落盘，明文不落盘
    const cookieFile = cookies ?? this.defaultCookiesFile;
    if (cookieFile !== undefined) {
      const cookiePath = resolveWithin(this.root, cookieFile);
      if (cookiePath === undefined) {
        return { ok: false, error: `Invalid arguments: cookies 路径 "${cookieFile}" 越出了项目根目录` };
      }
      try {
        const parsedCookies = parseNetscapeCookies(await readFile(cookiePath, 'utf8'));
        const host = hostOf(url);
        const forHost = host === undefined
          ? parsedCookies
          : parsedCookies.filter((c) => cookieDomainMatches(c.domain, host));
        if (forHost.length > 0) {
          cookieHeader = forHost.map((c) => `${c.name}=${c.value}`).join('; ');
          cookieIdentity = cookieHeader;
        }
      } catch (error: unknown) {
        if (cookies !== undefined) {
          const reason = error instanceof Error ? error.message : String(error);
          return { ok: false, error: `Cookies 文件不可读：${cookieFile}（${reason}）` };
        }
        cookieHeader = undefined; // 默认文件不存在：匿名访问即可
      }
    }

    // URL 校验（绝对性/协议/公网/重定向逐跳）集中在 safeFetch，不在此重复。
    // robots 检查先于一切网络动作（含缓存再验证）：礼貌开关由用户配置决定，模型不可翻转；
    // 也防被禁路径靠旧缓存绕开门。
    let crawlDelayMs = 0;
    if (this.robotsDefault === 'respect' && URL.canParse(url)) {
      const originUrl = new URL(url);
      if (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') {
        const policy = await this.robots.policy(originUrl.origin);
        if (!policy.allowed(originUrl.pathname + originUrl.search)) {
          return { ok: false, errorKind: 'policy', error: `被 robots.txt 拒绝抓取：${url}（如需用站点请改用 web-search/web-crawl）` };
        }
        if (policy.crawlDelaySec !== undefined) {
          crawlDelayMs = policy.crawlDelaySec * 1_000;
          const last = this.nextAllowedAt.get(originUrl.origin) ?? 0;
          const now = Date.now();
          const wait = last - now;
          // Crawl-delay 是站点写的数，没有上界：无界等待会让上面的最坏链预算形同废纸。
          // 等得起就睡（取消会提前唤醒）；等不起就如实拒绝——礼貌和挂钟两头都不欠。
          if (wait > MAX_CRAWL_DELAY_WAIT_MS) {
            return { ok: false, error: `站点要求抓取间隔 ≥${policy.crawlDelaySec}s，距下次可发已不足本工具 ${MAX_CRAWL_DELAY_WAIT_MS / 1000}s 的等待上限；请稍后重试或换来源` };
          }
          this.nextAllowedAt.set(originUrl.origin, Math.max(now, last) + policy.crawlDelaySec * 1_000);
          if (wait > 0) {await sleep(wait, context.signal);}
        }
      }
    }

    // 缓存查询在 robots 之后：新鲜命中不发网络；过期但有服务器指纹则带条件头再验证。
    // 仅 GET 参与（HEAD 结果与 GET 不同形）。缓存键刻意只用模型传入的头——会话头（Cookie/Referer）
    // 随浏览轨迹变化，进了键就等于每请求一条新缓存，命中率归零。
    const cache = this.cache;
    // 缓存键形状必须与 site-crawl 写的一致（[url, 头归一]）：登录态只在非空时追加第三段，
    // 匿名请求保持两段，跨工具缓存互操作不被破坏；登录态单独一个命名空间。
    const keyParts = cookieIdentity !== '' ? [url, stableHeaders(headers), cookieIdentity] : [url, stableHeaders(headers)];
    const cacheKey = cache !== undefined && use_cache && method === 'GET'
      ? ResponseCache.key('web-fetch', keyParts)
      : undefined;
    const stale = cache !== undefined && cacheKey !== undefined ? await cache.entry(cacheKey) : undefined;
    if (stale !== undefined && stale.fresh) {
      // 成功即清失败账：熔断只拦"连续失败"，缓存里有新鲜副本说明这个 URL 是活的。
      this.recentFailures.delete(url);
      this.router?.recordFetch([url]);
      return { ok: true, source: 'cache-fresh', data: annotateHit(stale.body, max_chars, offset, find, focus, '本地缓存命中') };
    }
    const conditional: Record<string, string> = {};
    if (stale?.etag !== undefined) {conditional['If-None-Match'] = stale.etag;}
    else if (stale?.lastModified !== undefined) {conditional['If-Modified-Since'] = stale.lastModified;}

    // 配额闸门在缓存之后：模型要的是新内容，本地已有的就不再烧一次网络额度。
    // 命中时额度的"够用"信号由回执给出，不依赖软截止到点才硬杀。
    const overBudget = this.budget.notice();
    if (overBudget !== undefined) {return { ok: false, errorKind: 'size', error: overBudget };}

    // 连续失败的 URL 不再发起网络请求；新鲜缓存命中已在上方提前返回。
    const blocked = this.failureMemoHit(url);
    if (blocked !== undefined) {return blocked;}

    // 到这里确定要发真实网络请求，记一次配额（重试与预热不再重复计）。
    this.budget.consume();
    let attempt = 0;
    const cancelled = { ok: false, errorKind: 'policy', error: '抓取已取消（用户中断或本轮预算到点），未返回内容' } as const;

      // 重试循环只有 return 一个出口，不存在循环体自然耗尽后的兜底死代码。
    for (;;) {
      if (aborted(context.signal)) {return cancelled;}
      try {
        // 每次现建截止信号：单跳超时叠加运行级取消（循环注入）；不留跨调用状态。
        const signal = deadlineSignal(this.requestTimeoutMs, context.signal);
        const response = await safeFetch(url, {
          method,
          headers: { 'User-Agent': AGENT_UA, ...headers, ...(cookieHeader !== undefined ? { Cookie: cookieHeader } : {}), ...conditional },
          signal,
        }, this.fetchOptions);

        // 访客墙（432/401/403/跳登录）：先取入口页建立游客态再重试。markWarmed 确保每个主机只预热一次。
        if (method === 'GET' && !response.ok
          && this.session.shouldWarmUp(url, response.status, response.url)) {
          this.session.markWarmed(url);
          await this.warmUp(url, context.signal);
          continue;
        }

        // 304：服务器确认内容未变——只花一个空头，刷新时间窗后复用旧副本。
        if (response.status === 304 && cache !== undefined && cacheKey !== undefined && stale !== undefined) {
          await cache.touch(cacheKey);
          this.router?.recordFetch([url]);
          return { ok: true, source: 'cache-revalidate', data: annotateHit(stale.body, max_chars, offset, find, focus, '缓存再验证命中(304)') };
        }

        // 非 2xx：不读体也要把连接还回池里，否则失败的页面会占着连接不放。
        if (!response.ok) {
          const detail = `HTTP ${response.status} ${response.statusText}`;
          // 默认只对 429/503 重试，显式 retry_on 可扩；两条路径统一用 attempt < maxRetries，
          // 与 timeoutMs 的预算公式（按 maxRetries 次重试算）保持同一口径。
          const retryable = retry_on === undefined
            ? (response.status === 429 || response.status === 503) && attempt < this.maxRetries
            : retry_on.includes(response.status) && attempt < this.maxRetries;
          const retryAfter = response.headers.get('retry-after');
          const wait = Math.max(this.retryDelayMs * (attempt + 1), crawlDelayMs, retryAfterMs(retryAfter));
          if (retryable && wait <= MAX_CRAWL_DELAY_WAIT_MS) {
            await discardBody(response);
            await sleep(wait, context.signal);
            attempt += 1;
            continue;
          }
          // 重试耗尽：报错前带上服务端说明（限体积），否则模型只知道码、不知道为什么。
          const why = attempt > 0 ? await excerptBody(response) : '';
          await discardBody(response);
          const note = retryable && wait > MAX_CRAWL_DELAY_WAIT_MS ? ' · 站点要求等待过久，未重试；请稍后再试或换来源' : '';
          this.recordFailure(url, detail);
          return { ok: false, errorKind: 'network', error: detail + note + (why === '' ? '' : ` · ${why}`) };
        }

        // 成功：二进制判定 → 体积闸门下读 body → 按类型提取 → 超长截断 → 返回。
        // 整读被 safe-body 拦下：超限的对方响应不该把本进程撑爆。
        const contentType = response.headers.get('content-type') ?? '';
        // content-type 已表明是二进制体（图片/PDF/压缩包）时不读响应：文本内容提取对它们没有意义。
        const declaredBinary = classifyBinaryBody(contentType, undefined);
        if (declaredBinary !== undefined) {
          await discardBody(response);
          return { ok: false, errorKind: 'binary', error: binaryNotice(declaredBinary, byteSizeOf(response.headers.get('content-length'))) };
        }
        const bodyRead = await readCappedText(response, this.maxBodyBytes);
        if (!bodyRead.ok) {return { ok: false, errorKind: 'size', error: bodyRead.error };}
        const raw = bodyRead.text;
        // 魔数兜底：content-type 自称文本、正文却是二进制（%PDF/GIF8/RIFF…WEBP/PK 都是
        // ASCII 稳定序列，有损解码后仍在；PNG/JPEG 魔数含非 ASCII 字节，由替换字符密度兜底）。
        const sniffed = classifyBinaryBody(contentType, raw);
        if (sniffed !== undefined) {
          return { ok: false, errorKind: 'binary', error: binaryNotice(sniffed, byteSizeOf(response.headers.get('content-length')) ?? raw.length) };
        }
        const body = isHtmlContent(contentType, raw) ? extractReadableText(raw) : raw;

        // 访客墙也可能返回 200 加空正文；必须显式报错，否则模型会误判为页面无内容。
        if (body.trim() === '') {
          const empty = `HTTP ${response.status} 但正文为空（可能是访客墙、需要登录态或接口已变）；不要据此断定该页无内容`;
          this.recordFailure(url, empty);
          return { ok: false, errorKind: 'empty', error: empty };
        }

        const truncated = windowed(body, max_chars, offset, find, focus);

        // 只存文本类 2xx 正文（存提取后的结果，命中时零解析成本）；顺带记下服务器指纹。
        if (cache !== undefined && cacheKey !== undefined) {
          const etag = response.headers.get('etag') ?? undefined;
          const lastModified = response.headers.get('last-modified') ?? undefined;
          if (isCacheableContentType(contentType)) {
            await cache.set(cacheKey, url, body, {
              ...(etag !== undefined ? { etag } : {}),
              ...(lastModified !== undefined ? { lastModified } : {}),
            });
          }
        }

        // 成功即清失败账： intermittent 的成功说明站点是活的，熔断只针对"连续失败"。
        this.recentFailures.delete(url);
        this.router?.recordFetch([url]);
        return { ok: true, source: 'network', data: truncated };
      } catch (error: unknown) {
        // 安全策略拒绝：不是网络错误，原样回喂模型。
        if (error instanceof FetchPolicyError) {
          return { ok: false, errorKind: 'policy', error: error.message };
        }
        // 取消必须先看：它是"我们主动停手"，不是"网络坏了所以退回旧副本"。
        // 早先没有这一步，Ctrl+C 或预算到点时若本地恰好有旧缓存，本工具会返回 ok:true
        // 把陈旧内容当成功交出去——取消被伪装成一次成功抓取，模型据此继续答题。
        if (aborted(context.signal)) {
          return cancelled;
        }
        // 再验证请求失败但本地有旧副本：降级用旧内容（stale 优于无）。
        if (stale !== undefined && cacheKey !== undefined) {
          return { ok: true, source: 'cache-stale', data: annotateHit(stale.body, max_chars, offset, find, focus, '再验证失败，返回本地旧副本') };
        }
        const hint = proxyHint(error);
        const reason = error instanceof Error ? error.message : String(error);

        // 超时/中止 → 可重试；其它（断网、DNS）→ 不重试，直接失败。
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
          if (attempt < this.maxRetries) {
            await sleep(this.retryDelayMs * (attempt + 1), context.signal);
            attempt += 1;
            continue;
          }
          this.recordFailure(url, `timed out after ${this.requestTimeoutMs}ms per hop`);
          return { ok: false, errorKind: 'timeout', error: `Network Error: request timed out after ${this.requestTimeoutMs}ms per hop (retry chain budget ${this.timeoutMs}ms)` };
        }

        this.recordFailure(url, reason);
        return { ok: false, errorKind: 'network', error: `Network Error: ${reason}${hint === undefined ? '' : `（${hint}）`}` };
      }
    }
  }

  /**
   * 记一次失败（连续失败登记簿，见 FAILURE_MEMO_TTL_MS）。只留最近一次错误原文，
   * 供短路时回喂——模型需要知道"为什么被拒"才能换对路。
   */
  private recordFailure(url: string, error: string): void {
    const now = Date.now();
    const existing = this.recentFailures.get(url);
    if (existing !== undefined && now - existing.at > FAILURE_MEMO_TTL_MS) {this.recentFailures.delete(url);}
    const count = (this.recentFailures.get(url)?.count ?? 0) + 1;
    this.recentFailures.set(url, { count, lastError: error.slice(0, 160), at: now });
    while (this.recentFailures.size > FAILURE_MEMO_CAP) {
      const oldest = this.recentFailures.keys().next();
      if (oldest.done === true) {break;}
      this.recentFailures.delete(oldest.value);
    }
  }

  /** 熔断检查：同 URL 连续失败已达阈值 → 不再发网络请求，把失败史实回喂并指引换路。 */
  private failureMemoHit(url: string): ToolResult | undefined {
    const memo = this.recentFailures.get(url);
    if (memo === undefined || Date.now() - memo.at > FAILURE_MEMO_TTL_MS || memo.count < FAILURE_BLOCK_THRESHOLD) {
      return undefined;
    }
    return {
      ok: false,
      errorKind: 'network',
      error: `该地址已连续失败 ${memo.count} 次（最近：${memo.lastError}）。重复抓同一 URL 不会更好：`
        + '请换来源、换方法（如用 web-search 找别的页面），或如实告知用户无法访问。',
    };
  }

  /**
   * 访客预热：取站点根页，跟完重定向链（入口页常 302 到通行证域，游客 cookie 在那里下发）。
   * 正文不读也不报错——要的是 jar 里多出的几条 cookie，不是内容；因此也不计入重试次数。
   */
  private async warmUp(url: string, signal?: AbortSignal): Promise<void> {
    const entry = SiteSession.entryUrl(url);
    if (entry === undefined) {return;}
    try {
      const response = await safeFetch(entry, {
        method: 'GET',
        headers: { 'User-Agent': AGENT_UA, Accept: 'text/html' },
        signal: deadlineSignal(this.requestTimeoutMs, signal),
      }, this.fetchOptions);
      await discardBody(response);   // 要的是 jar 里的 cookie，不是正文；丢弃走唯一出口
    } catch {/* 预热失败不阻断：重试原请求后会走正常错误分支 */}
  }
}

function retryAfterMs(header: string | null): number {
  if (header === null) {return 0;}
  if (/^\d+$/.test(header)) {return Number(header) * 1_000;}
  const when = Date.parse(header);
  return Number.isNaN(when) ? 0 : Math.max(0, when - Date.now());
}

/** 失败响应里的服务端说明：只为让模型看清"为什么被拒"，限体积、失败即空串。 */
async function excerptBody(response: Response): Promise<string> {
  const read = await readCappedText(response, MAX_ERROR_DETAIL);
  if (!read.ok) {return '';}
  const oneLine = read.text.replace(/\s+/g, ' ').trim();
  return oneLine === '' ? '' : oneLine.slice(0, 200);
}

/** 请求 URL 的主机名（小写）；坏 URL 返回 undefined。 */
function hostOf(raw: string): string | undefined {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === '' ? undefined : host;
  } catch {return undefined;}
}

/**
 * cookie 域能否发给主机：Netscape 域前导点表示可配子域（.zhihu.com 配 www.zhihu.com），
 * 无点则主机全等。少了点边界检查会把 notzhihu.com 当 zhihu.com。
 */
function cookieDomainMatches(cookieDomain: string, host: string): boolean {
  const domain = cookieDomain.toLowerCase().replace(/^\./, '');
  const target = host.toLowerCase();
  return target === domain || target.endsWith(`.${domain}`);
}

/** 请求头进缓存键前归一：同义头顺不同写法不该拆成多条缓存。 */
function stableHeaders(headers: Record<string, string> | undefined): string {
  if (headers === undefined) {return '';}
  return Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim()] as const)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/** 命中回喂时标明来源与上限内截断，让模型知道这是旧快照（find/focus 在命中副本上同样有效）。 */
function annotateHit(
  body: string, maxChars: number, offset: number, find: string | undefined, focus: string | undefined, label: string,
): string {
  return `[${label}]\n${windowed(body, maxChars, offset, find, focus)}`;
}

/**
 * 取回窗口的唯一写法：offset 起点、maxChars 长度、find 定位、focus 摘录共用同一套正文坐标
 * （标注里的位置都是原始正文的下标，模型据此可继续 offset）。
 * 正常路径与三种缓存命中都走它——各写一遍迟早漂移成"命中时标注格式不一样"。
 * focus 优先于 find：传了 focus 就是在要压缩后的相关句，而不是命中窗口。
 */
function windowed(body: string, maxChars: number, offset: number, find?: string, focus?: string): string {
  if (focus !== undefined) {
    return `[按关键词摘录「${focus.trim()}」]（正文共 ${body.length} 字符，需要原文上下文请传 find/offset）\n`
      + extractRelevant(body, focus, Math.min(maxChars, 1_200));
  }
  if (find === undefined) {
    const slice = offset > 0 ? body.slice(offset) : body;
    const head = offset > 0 ? `[偏移 ${offset}]（总长 ${body.length}）\n` : '';
    return head + truncateText(slice, maxChars);
  }
  const search = body.slice(offset);
  const hits = [...search.matchAll(findPattern(find))];
  if (hits.length === 0) {
    const where = offset > 0 ? `从第 ${offset} 字符起` : '全文';
    const next = offset > 0
      ? '可把 offset 归零从头找、换更短的关键词，或按 offset 分段读。'
      : '可换更短的关键词，或按 offset 分段读确认这段正文是否存在。';
    return `[未命中] ${where}没找到「${find.trim()}」（正文总长 ${body.length}）。${next}`;
  }
  const at = offset + (hits[0]?.index ?? 0);
  // 命中点摆在窗口前 1/3：前面留一点上下文，后面留更多正文（结论句通常跟在命中之后）。
  const start = Math.max(0, at - Math.floor(maxChars / 3));
  const total = hits.length >= MATCH_REPORT_CAP ? `${MATCH_REPORT_CAP}+` : String(hits.length);
  return `[命中第 1/${total} 处（第 ${at} 字符，正文总长 ${body.length}）]\n`
    + truncateText(body.slice(start), maxChars);
}

/**
 * 把模型的查找串编成"逐词宽容"的正则：词与词之间允许出现至多 FIND_GAP 个空白或标点，
 * 因为提取后的正文常把同一句话拆到多行或用标点隔开；严格匹配会漏掉命中，迫使调用方重复取整页。
 * 间隔有上限，是为了不在两段无关正文之间制造假命中。所有词内元字符转义：
 * 这里收的是原话，不是正则语法。
 */
function findPattern(needle: string): RegExp {
  const words = needle.trim().split(/\s+/).filter((word) => word !== '')
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(words.join('[\\s\\W]{0,8}'), 'gi');
}

/** 判断响应是否应走 HTML 正文提取。 */
function isHtmlContent(contentType: string, body: string): boolean {
  if (contentType.includes('text/html') || contentType.includes('application/xhtml')) {
    return true;
  }
  const trimmed = body.trimStart().toLowerCase();
  return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
}

/**
 * 用 readability 提取网页正文，再用 cheerio 转成带换行的纯文本。
 * 解析失败回退轻量正则清洗（cleanHtml），保证总有可返回的输出。
 */
export function extractReadableText(html: string): string {
  try {
    const { document } = parseHTML(html);
    const article = new Readability(document).parse();
    const content = article?.content ?? `<body>${document.body?.textContent ?? ''}</body>`;

    const $ = load(content);
    $('script, style, noscript').remove();
    return $('body')
      .text()
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } catch {
    return cleanHtml(html);
  }
}
