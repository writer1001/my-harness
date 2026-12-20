/**
 * robots.ts —— robots.txt 的解析与按站点缓存
 *
 * robots.txt 是站点声明"哪些路径不要爬"的文本文件。本模块分两块：parseRobots 做纯解析，
 * 按 UA 分组、allow/disallow 取最长前缀命中、读 Crawl-delay；RobotsCache 按 origin 拉取并缓存。
 * 拉不到时一律 fail-open 放行：个人工具以可用性为先，搜索引擎工业实践对 4xx 同样放行。
 * 两类失败区别对待：4xx/5xx 是站点确实答复，缓存半小时；瞬时错误与策略拒绝不缓存，
 * 下次重拉——避免一次抽风把整站锁在"永久放行"。
 *
 * UA 匹配采用命中组合并：全局组与专属组的规则同池取最长，比 RFC 9305 的"最具体单组"
 * 更保守，礼貌宁可过严。是否启用策略由用户配置 crawl.robots 决定，从不出现在工具参数里：
 * 礼貌开关归用户不归模型。取值本身是契约（types/crawl.ts），本模块只做解析与缓存。
 */
import { safeFetch, DEFAULT_MAX_REDIRECTS, type SafeFetchOptions } from './safe-fetch.js';
import { MAX_ROBOTS_BODY, readCappedText } from './safe-body.js';

/** 发给 robots.txt 与站点的 agent 标识（robots 匹配用，非浏览器 UA）。 */
export const AGENT_UA = 'dsh-agent/0.1';

/** 一个 origin 的解析结果：路径判定函数 + 可选的爬取间隔（秒，支持小数）。 */
export interface RobotsPolicy {
  allowed(pathWithQuery: string): boolean;
  readonly crawlDelaySec?: number;
}

interface RobotsRule {
  readonly kind: 'allow' | 'disallow';
  readonly pattern: string;
}

interface RobotsGroup {
  readonly agents: string[];
  readonly rules: RobotsRule[];
  crawlDelaySec?: number;
}

const ALLOW_ALL: RobotsPolicy = { allowed: () => true };

/**
 * pattern 是路径前缀模式：`*` 通配任意串，尾部 `$` 表示精确匹配整段路径。
 * 转成"从头匹配"的正则（不锚定结尾，除非 $）——与 Google/Sphinx 语义一致。
 */
function patternToRegExp(pattern: string): RegExp {
  const exact = pattern.endsWith('$');
  const body = exact ? pattern.slice(0, -1) : pattern;
  const quoted = body.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${quoted}${exact ? '$' : ''}`);
}

/** 组内挑"命中的最长规则"；同长度时 allow 覆盖 disallow（Google 约定：先出现的 deny 被后来的 allow 翻）。 */
function decide(rules: readonly RobotsRule[], path: string): boolean {
  let best: RobotsRule | undefined;
  let bestLen = -1;
  for (const rule of rules) {
    if (rule.pattern.length < bestLen) {continue;}
    if (!patternToRegExp(rule.pattern).test(path)) {continue;}
    // 同长度且已命中 allow → 不被后来的同类长度规则覆盖；反之 allow 可覆盖同长 disallow。
    if (rule.pattern.length === bestLen && best?.kind === 'allow') {continue;}
    best = rule;
    bestLen = rule.pattern.length;
  }
  return best === undefined || best.kind === 'allow';
}

/** 解析 robots.txt 正文，按 userAgent（默认 AGENT_UA）选组。 */
export function parseRobots(text: string, userAgent: string = AGENT_UA): RobotsPolicy {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | undefined;
  let prevWasAgent = false; // 连续多行 User-agent 并入同组；出现规则行后再见 UA 行即开新组

  for (const rawLine of text.split('\n')) {
    const line = (rawLine.split('#')[0] ?? '').trim();
    if (line === '') {continue;}
    const sep = line.indexOf(':');
    if (sep === -1) {continue;}
    const field = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();

    if (field === 'user-agent') {
      if (prevWasAgent && current !== undefined) {
        current.agents.push(value.toLowerCase());
      } else {
        current = { agents: [value.toLowerCase()], rules: [] };
        groups.push(current);
        prevWasAgent = true;
      }
      continue;
    }
    prevWasAgent = false;

    if (field === 'allow' || field === 'disallow') {
      // Disallow: 空值 = 明示全放行，不产生规则；非法（无冒号后值）同样跳过。
      if (current !== undefined && value !== '') {
        current.rules.push({ kind: field, pattern: value });
      }
    } else if (field === 'crawl-delay' && current !== undefined) {
      const delay = Number.parseFloat(value);
      if (Number.isFinite(delay) && delay >= 0) {current.crawlDelaySec = delay;}
    }
  }

  const uaLower = userAgent.toLowerCase();
  const matched = groups.filter((group) =>
    group.agents.some((agent) => agent === '*' || (agent !== '' && uaLower.includes(agent))),
  );
  if (matched.length === 0) {return ALLOW_ALL;}

  const rules = matched.flatMap((group) => group.rules);
  const delays = matched.map((group) => group.crawlDelaySec).filter((n): n is number => n !== undefined);
  return {
    allowed: (path) => decide(rules, path),
    ...(delays.length > 0 ? { crawlDelaySec: Math.max(...delays) } : {}),
  };
}

/**
 * robots.txt 冷拉一跳的上限。这个值被 web-fetch 的自声明挂钟计入（两处共用常量，
 * 防止一侧改动把另一侧的预算算成谎）。
 */
export const DEFAULT_ROBOTS_FETCH_MS = 5_000;

/** 规则缓存的缺省 TTL（毫秒）：拉不到时 fail-open 且下次重拉，避免一次抽风把整站锁在"永久放行"。 */
const DEFAULT_RULES_TTL_MS = 30 * 60_000;

/** RobotsCache 的构造契约：网络实现与 SSRF 口径由宿主工具注入。 */
export interface RobotsCacheOptions {
  readonly fetchImpl?: typeof fetch;
  readonly ttlMs?: number;
  readonly timeoutMs?: number;
  /** 仅供集成测试本地服务器；对外装配不开放。 */
  readonly allowPrivate?: boolean;
  /** 装配层注入：已知走代理时只按字面量判私址。 */
  readonly viaProxy: boolean;
}

/**
 * 按 origin 缓存 robots 策略。fetchImpl 注入便于离线测试；allowPrivate 透自宿主工具。
 * robots 探测也是网络请求：私址且不放行时在发包前就被策略拒绝，拿礼貌检查当 SSRF 探针的
 * 路子同样堵死；正文还过体积闸门，超限按"拉不到"处理。
 */
export class RobotsCache {
  private readonly entries = new Map<string, { at: number; promise: Promise<RobotsPolicy> }>();
  /** 每次 safeFetch 的共用参数（网络实现、私址/代理口径）：成组传向同一目标，只持这一份。 */
  private readonly fetchOptions: SafeFetchOptions;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;

  constructor(options: RobotsCacheOptions) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const allowPrivate = options.allowPrivate ?? false;
    this.fetchOptions = { fetchImpl, maxRedirects: DEFAULT_MAX_REDIRECTS, allowPrivate, viaProxy: options.viaProxy };
    this.ttlMs = options.ttlMs ?? DEFAULT_RULES_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ROBOTS_FETCH_MS;
  }

  policy(origin: string): Promise<RobotsPolicy> {
    const hit = this.entries.get(origin);
    if (hit !== undefined && Date.now() - hit.at < this.ttlMs) {return hit.promise;}
    const promise = this.fetchPolicy(origin).catch(() => {
      // 瞬时错误：fail-open 且移除条目，下次重拉。
      this.entries.delete(origin);
      return ALLOW_ALL;
    });
    this.entries.set(origin, { at: Date.now(), promise });
    return promise;
  }

  /** 当前缓存了几个 origin（测试/诊断用）。 */
  get size(): number {return this.entries.size;}

  private async fetchPolicy(origin: string): Promise<RobotsPolicy> {
    // robots 探测也是网络请求：经 safeFetch 做协议/公网/逐跳重定向校验。
    // FetchPolicyError（私址）会冒到 policy() 的 catch → fail-open，且内网一个包都收不到。
    const response = await safeFetch(`${origin}/robots.txt`, {
      headers: { 'User-Agent': AGENT_UA },
      signal: AbortSignal.timeout(this.timeoutMs),
    }, this.fetchOptions);
    if (!response.ok) {return ALLOW_ALL;}
    // 正文同样过体积闸门：拒收则当"拉不到"处理，fail-open 且不缓存。
    const body = await readCappedText(response, MAX_ROBOTS_BODY);
    if (!body.ok) {throw new Error('robots.txt 超过体积上限');}
    return parseRobots(body.text);
  }
}
