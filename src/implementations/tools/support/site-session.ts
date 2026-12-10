/**
 * site-session.ts —— 站点侧浏览态（L5：cookie jar + Referer 链 + 访客预热）
 *
 * 为什么需要：实测（docs/measurements.md）显示很多站拒绝"冷请求"——微博的容器接口对无 cookie
 * 请求直接返 432，而其入口页 302 到 visitor 域后会下发 WEIBOCN_FROM；X 下发 guest_id/ct0 才给读
 * 公开内容；B站首页下发 buvid3 设备指纹。这类站点不缺权限，缺的是一次正常的访问次序。本模块
 * 把"我在这个站上已经走过哪些路"记下来并在后续请求里带上，使逐页抓取像一次浏览而非一串孤立探测。
 *
 * 三件事，缺一件就不完整：
 * - **cookie jar**：吃 Set-Cookie，按标准域/路径/过期语义在后续请求里回带（不靠主机名相等，
 *   微博的 cookie 下发在 visitor.passport.weibo.cn，取用要在 m.weibo.cn）。
 * - **Referer 链**：同主机内带上一跳 URL 作 Referer。不少站看 Referer 判"是否站内跳转来"。
 * - **访客预热**：撞上访客墙特征（432/401/403/跳登录）时，先取一次站点入口页把游客身份建立起来，
 *   再重试原请求。**按需触发**而非每次先访问：无条件预热会把每个站都多打一发请求，既慢又失礼。
 *
 * 本模块只管状态，不发请求：网络动作留在宿主工具里经 safeFetch 走（协议白名单、SSRF 逐跳、
 * 体积闸门都在那条路上）。所以对外只有"取请求头 / 回报响应 / 问要不要预热"三类。
 *
 * 三条硬纪律：
 * 1. **cookie 值不外泄**：不进工具回喂文本、不进 trace、不进日志。诊断只看计数。
 * 2. **不跨进程持久化**：jar 只在内存，进程重启即失。落盘等于造一份 trace 与缓存之外的第三态，
 *    续跑时"看不见的状态"会让复现失效；游客态重来一次很便宜，不值得换。
 * 3. **不冒充身份**：本模块只接受站点自己下发的 Set-Cookie，不从用户 cookies 文件播种。
 *    将来若接用户登录态，该主机的响应必须禁写磁盘缓存（账户内容不该躺在 .cache 里）——
 *    这条现在没有触发路径，写在 isPrivateCacheAllowed 里等着。
 *
 * 实例是长生命周期的（随工具实例存活，跨调用复用），这与"工具不得持有每次调用的可变状态"
 * 不冲突：记的是站点侧的性能/身份态，与 RobotsCache、Crawl-delay 登记簿同类，不是某次调用的中间量。
 * 上限与超期都有淘汰，不会无界增长。
 */

/** 一条已记下的 cookie。domain 为空串表示"仅限下发主机"（Set-Cookie 未写 Domain 属性）。 */
interface CookieRecord {
  readonly name: string;
  readonly value: string;
  /** 生效域：写了 Domain 属性时为该域；未写时为下发主机且 hostOnly=true。 */
  readonly domain: string;
  /** true 表示仅回原主机（标准语义）：子域不算同域，否则 host-only cookie 会被带到 abs.x.com。 */
  readonly hostOnly: boolean;
  readonly path: string;
  /** 过期时刻（epoch ms）；会话级 cookie 为 undefined（随实例存活期结束而失）。 */
  readonly expiresAt?: number;
}

/** 每个主机的访问轨迹。 */
interface HostTrail {
  /** 上一跳完整 URL，作为下一次同主机请求的 Referer。 */
  lastUrl?: string;
  /** 上次发出请求的时刻（epoch ms），供节奏判定。 */
  lastAt?: number;
  /** 是否已做过访客预热（只试一次，免得卡死的站被反复敲门）。 */
  warmed: boolean;
  /**
   * 该主机对会话态反感：带上游客 cookie 反而被风控拒（实测 B站投稿列表 200→412）。
   * 命中一次即置位，后续不再对该主机发 cookie。只记现象不归因。
   */
  cookieHarmful: boolean;
}

const MAX_HOSTS = 64;
const MAX_COOKIES = 256;
/** 轨迹闲置超此值即淘汰：长时间不碰的站，它的"上一跳"已无拟人意义。 */
const TRAIL_TTL_MS = 30 * 60_000;

export class SiteSession {
  private cookies: CookieRecord[] = [];
  private readonly trails = new Map<string, HostTrail>();
  /** 关闭后本模块退化成"什么都不加"：装配层由 crawl.session 决定。 */
  readonly enabled: boolean;

  constructor(options: { enabled?: boolean } = {}) {
    this.enabled = options.enabled ?? true;
  }

  /**
   * 该 URL 应附带的会话请求头（Cookie / Referer）。禁用或无内容时返回空对象，
   * 宿主可直接展开进请求头，不必判空。
   */
  requestHeaders(url: string): Record<string, string> {
    if (!this.enabled) {return {};}
    const host = hostOf(url);
    if (host === undefined) {return {};}
    const muted = this.trails.get(host)?.cookieHarmful === true;
    const cookie = muted ? undefined : this.cookieHeaderFor(host, pathOf(url));
    const referer = this.trails.get(host)?.lastUrl;
    return {
      ...(cookie !== undefined ? { Cookie: cookie } : {}),
      ...(referer !== undefined && !samePath(referer, url) ? { Referer: referer } : {}),
    };
  }

  /**
   * 回报一次请求-响应对：吃下 Set-Cookie、记录访问时刻与终点 URL。
   * 必须在每一跳（含重定向中间跳）上调用，否则 302 链里下发的游客 cookie 会丢。
   */
  observe(requestUrl: string, response: Response): void {
    if (!this.enabled) {return;}
    const host = hostOf(requestUrl);
    if (host === undefined) {return;}
    this.recordCookies(host, response.headers.getSetCookie?.() ?? []);
    const trail = this.trailFor(host);
    trail.lastAt = Date.now();
    // 带 cookie 却被 412 拒 → 归因到会话态，该主机从此不发 cookie。
    // 只认 412：401/403 往往是"还缺登录态"，那是预热能解的，不能当成 cookie 有害。
    if (response.status === 412 && this.cookieHeaderFor(host, pathOf(requestUrl)) !== undefined) {
      trail.cookieHarmful = true;
      this.forgetCookiesOf(host);
    }
    // Referer 记请求终点：跟完重定向后落地的那一页，才是"我确实看过"的证据。
    const landed = hostOf(response.url) !== undefined ? response.url : requestUrl;
    trail.lastUrl = landed;
    this.trim();
  }

  /** 同主机上次请求时刻；未记录过返回 undefined（首次访问不必等）。 */
  lastHitAt(url: string): number | undefined {
    const host = hostOf(url);
    return host === undefined ? undefined : this.trails.get(host)?.lastAt;
  }

  /** 标记已发出请求，让节奏对连续快取生效（宿主在真正发请求前调）。 */
  markSent(url: string): void {
    const host = hostOf(url);
    if (host === undefined) {return;}
    this.trailFor(host).lastAt = Date.now();
  }

  /**
   * 是否该为这个响应做一次访客预热。判据来自实测的三类访客墙：
   * 432（微博的"要访客 cookie"专有码）、401/403（知乎直接拒）、以及 3xx 落地到登录/通行证路径。
   * 429 不在此列——那是速率与信誉问题，敲门反而加重；只试一次，warmed 之后不再试。
   */
  shouldWarmUp(url: string, status: number, landedUrl: string): boolean {
    if (!this.enabled) {return false;}
    if (new URL(url).hostname === 'localhost') {return false;}
    const host = hostOf(url);
    if (host === undefined || (this.trails.get(host)?.warmed ?? false)) {return false;}
    if (status === 432 || status === 401 || status === 403) {return true;}
    if (status >= 300 && status < 400) {return /login|passport|visitor|signin/i.test(landedUrl);}
    return false;
  }

  /** 入口页地址：预热只访问站点根，路径不由模型输入决定，因此不构成新的 SSRF 面。 */
  markWarmed(url: string): void {
    const host = hostOf(url);
    if (host === undefined) {return;}
    this.trailFor(host).warmed = true;
  }

  /** 站点根，供宿主发预热请求。 */
  static entryUrl(url: string): string | undefined {
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {return undefined;}
      return `${u.origin}/`;
    } catch {return undefined;}
  }

  /** 该主机的响应能否写磁盘缓存。见文件头纪律 3——目前没有触发路径，留作接登录态时的闸。 */
  isCacheAllowed(_url: string): boolean {return true;}

  /** 已记 cookie 条数与主机数（诊断与测试用，只给计数不给值）。 */
  get stats(): { cookies: number; hosts: number } {
    return { cookies: this.cookies.length, hosts: this.trails.size };
  }

  /** 清空（测试隔离、或用户要求"忘掉这个站"时用）。 */
  reset(): void {
    this.cookies = [];
    this.trails.clear();
  }

  private trailFor(host: string): HostTrail {
    const hit = this.trails.get(host);
    if (hit !== undefined) {return hit;}
    if (this.trails.size >= MAX_HOSTS) {
      // 容量满：丢掉最久未碰的一条，而不是拒绝新站——新站更可能是当前任务要用的。
      let oldest: string | undefined;
      let oldestAt = Infinity;
      for (const [key, trail] of this.trails) {
        const at = trail.lastAt ?? 0;
        if (at < oldestAt) {oldest = key; oldestAt = at;}
      }
      if (oldest !== undefined) {this.trails.delete(oldest);}
    }
    const fresh: HostTrail = { warmed: false, cookieHarmful: false };
    this.trails.set(host, fresh);
    return fresh;
  }

  /** 抹掉对该主机生效的全部 cookie（含后缀匹配命中的）。 */
  private forgetCookiesOf(host: string): void {
    this.cookies = this.cookies.filter((c) => !cookieApplies(c, host.toLowerCase()));
  }

  private recordCookies(host: string, rawCookies: readonly string[]): void {
    const now = Date.now();
    for (const raw of rawCookies) {
      const parsed = parseSetCookie(raw, host, now);
      if (parsed === undefined) {continue;}
      // 同名同域同路径视为覆盖（标准语义）；删除指令（过期已过或空值）则摘掉。
      const key = (c: CookieRecord): string => `${c.name}\u0000${c.domain}\u0000${c.hostOnly}\u0000${c.path}`;
      this.cookies = this.cookies.filter((c) => key(c) !== key(parsed));
      const dead = parsed.expiresAt !== undefined && parsed.expiresAt <= now;
      if (!dead && parsed.value !== '') {this.cookies.push(parsed);}
    }
  }

  private cookieHeaderFor(host: string, path: string): string | undefined {
    const now = Date.now();
    const live = this.cookies.filter((c) => (c.expiresAt ?? Infinity) > now)
      .filter((c) => cookieApplies(c, host) && pathMatches(c.path, path));
    if (live.length === 0) {return undefined;}
    // 长路径优先（RFC 6265 的排序倾向）：更具体的 cookie 排在前面
    const sorted = [...live].sort((a, b) => b.path.length - a.path.length || a.name.localeCompare(b.name));
    return sorted.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  /** 清掉过期 cookie 与闲置轨迹。 */
  private trim(): void {
    const now = Date.now();
    this.cookies = this.cookies.filter((c) => (c.expiresAt ?? Infinity) > now);
    if (this.cookies.length > MAX_COOKIES) {
      this.cookies = this.cookies.slice(this.cookies.length - MAX_COOKIES);
    }
    for (const [host, trail] of this.trails) {
      if (trail.lastAt !== undefined && now - trail.lastAt > TRAIL_TTL_MS) {this.trails.delete(host);}
    }
  }
}

function hostOf(url: string): string | undefined {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === '' ? undefined : host;
  } catch {return undefined;}
}

function pathOf(url: string): string {
  try {
    const path = new URL(url).pathname;
    return path === '' ? '/' : path;
  } catch {return '/';}
}

function samePath(a: string, b: string): boolean {
  try {
    const ua = new URL(a); const ub = new URL(b);
    return ua.hostname === ub.hostname && ua.pathname === ub.pathname;
  } catch {return false;}
}

/**
 * cookie 能否发给这个主机：host-only 必须主机全等（Set-Cookie 没写 Domain 的标准语义），
 * 写了 Domain 的按后缀匹配。两者弄混会把 x.com 的访客 token 发到 abs.x.com 这种子域接管位。
 */
function cookieApplies(cookie: CookieRecord, host: string): boolean {
  const target = host.toLowerCase();
  if (cookie.hostOnly) {return cookie.domain === target;}
  return domainMatches(cookie.domain, target);
}

/**
 * cookie 域匹配（RFC 6265 简化版）：相等，或 cookie 域是主机的**点边界后缀**。
 * `weibo.cn` 能配 `m.weibo.cn`，但不能配 `notweibo.cn`——少了点边界检查就会跨站漏 cookie。
 */
function domainMatches(cookieDomain: string, host: string): boolean {
  const domain = cookieDomain.toLowerCase().replace(/^\./, '');
  if (domain === host.toLowerCase()) {return true;}
  return host.toLowerCase().endsWith(`.${domain}`);
}

/** cookie 路径匹配：路径相等、cookie 路径为根，或主机路径落在 cookie 路径之下（同样看点边界）。 */
function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (cookiePath === '/' || cookiePath === '') {return true;}
  if (requestPath === cookiePath) {return true;}
  return requestPath.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`);
}

/**
 * 解析一条 Set-Cookie。只取会话需要的四件事：名值、Domain、Path、有效期（Expires 或 Max-Age）。
 * Secure/HttpOnly/SameSite 等属性我们不执行（本框架不跑 JS，也不在无 TLS 场景发敏感 cookie——
 * http 目标本就少见），因此忽略。缺 Domain 时按标准只发回原主机（domain 留空即精确匹配）。
 */
function parseSetCookie(raw: string, host: string, now: number): CookieRecord | undefined {
  const parts = raw.split(';').map((p) => p.trim()).filter((p) => p !== '');
  const head = parts[0] ?? '';
  const eq = head.indexOf('=');
  if (eq <= 0) {return undefined;}
  const name = head.slice(0, eq).trim();
  const value = head.slice(eq + 1).trim();
  if (name === '') {return undefined;}
  let domain = host.toLowerCase();
  let hostOnly = true;
  let path = '/';
  let expiresAt: number | undefined;
  for (const attr of parts.slice(1)) {
    const [kRaw, vRaw] = attr.split('=');
    const k = (kRaw ?? '').trim().toLowerCase();
    const v = (vRaw ?? '').trim();
    if (k === 'domain') {
      // 写了 Domain 才启用后缀匹配；属性值不是主机自身或其祖先域时按标准应丢弃，
      // 我们保守地接受但仅限后缀匹配（跨站种 cookie 需要站点先拿到那台的响应，机会不在这里）。
      domain = v.replace(/^\./, '').toLowerCase();
      hostOnly = false;
    } else if (k === 'path' && v !== '') {path = v.startsWith('/') ? v : `/${v}`;}
    else if (k === 'max-age') {
      const secs = Number.parseInt(v, 10);
      if (Number.isFinite(secs)) {expiresAt = now + secs * 1000;}
    } else if (k === 'expires') {
      const at = Date.parse(v);
      if (Number.isFinite(at)) {expiresAt = at;}
    }
  }
  return { name, value, domain, hostOnly, path, ...(expiresAt !== undefined ? { expiresAt } : {}) };
}
