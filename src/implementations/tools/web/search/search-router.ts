/**
 * search-router.ts —— 检索后端的会话级评分与冷却
 *
 * 解决的问题：多家检索后端按固定顺序轮询，排在前面那家一旦变差（限流、结果质量下滑、
 * 延迟飙升），每一轮都要先白等它一次才换到下一家——限时评测里这是整段预算的浪费。
 * 本模块记下每家的实际表现，据此重排顺序并给故障后端设冷却期。
 *
 * 评分的核心是**抓取命中率**：某家给出的 URL 后来真被 web-fetch 成功取回，才算它帮上了忙。
 * 单看"返回了非空结果"会把一堆标题党页面评为好后端，而那正是模型后面取不到内容的来源。
 * 用下游行为给上游打分，是这个模块存在的理由。
 *
 * 只记聚合计数与一小窗待归因的 URL，不存查询词与页面正文——评分要的是统计量，不是内容。
 */
import { urlKey } from '../../../../utils/url-key.js';

/** 待归因窗口：超过这个时长的检索结果不再参与命中判定。 */
const HIT_WINDOW_MS = 120_000;
/** 可重试故障的冷却（超时、坏响应）：够等一次恢复，又不至于整题不用它。 */
const RETRY_COOLDOWN_MS = 60_000;
/** 鉴权故障的冷却（401/403）：这个键在题内基本修不好，长冷却避免每轮白试。 */
const AUTH_COOLDOWN_MS = 5 * 60_000;
/** 配额耗尽的冷却（402）：额度按小时恢复。 */
const QUOTA_COOLDOWN_MS = 60 * 60_000;
/** 待归因 URL 总量上限：只留最近的，命中判定要的是"刚搜完就抓"的那一批。 */
const MAX_PENDING_SOURCES = 64;
/** 单次检索最多登记几条待归因 URL：条数再多也只有头几条会被真的去抓。 */
const MAX_PENDING_PER_SEARCH = 8;

interface ProviderStats {
  attempts: number;
  nonEmpty: number;
  hits: number;
  totalLatencyMs: number;
  cooldownUntil: number;
}

interface PendingSource {
  readonly key: string;
  readonly provider: string;
  readonly attemptId: number;
  readonly at: number;
}

/** 一次检索尝试（已由调用方归一化）。 */
export interface SearchOutcome {
  readonly provider: string;
  /** 该后端返回的来源 URL；失败或无结果时为空。 */
  readonly sources: readonly string[];
  readonly latencyMs: number;
  /** 被捕获的故障；请求正常完成时省略。 */
  readonly error?: unknown;
}

/** 供测试注入时钟与窗口。 */
export interface SearchRouterOptions {
  readonly now?: () => number;
  readonly hitWindowMs?: number;
}

/**
 * 判定一次故障该不该冷却、冷却多久。
 * 返回 0 表示不冷却（未知错误类型不该被当成"这家坏了"）。
 */
function cooldownFor(error: unknown): number {
  if (!(error instanceof Error)) {return 0;}
  const message = `${error.name} ${error.message}`;
  const status = (error as Error & { status?: number }).status;
  if (status === 401 || status === 403 || /\b40[13]\b/.test(message)) {return AUTH_COOLDOWN_MS;}
  if (status === 402 || /quota|额度|insufficient/i.test(message)) {return QUOTA_COOLDOWN_MS;}
  if (/timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed/i.test(message)) {
    return RETRY_COOLDOWN_MS;
  }
  return 0;
}

/**
 * 会话级检索路由。
 *
 * 打分把非空率、抓取命中率与速度合成一个数；计数从"一次成功一次失败"起步，
 * 因此没见过的新后端停在中间值，不会因一次采样就跳到榜首或榜尾。
 */
export class SearchRouter {
  private readonly now: () => number;
  private readonly hitWindowMs: number;
  private readonly stats = new Map<string, ProviderStats>();
  private pending: PendingSource[] = [];
  private nextAttemptId = 0;

  constructor(options: SearchRouterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.hitWindowMs = options.hitWindowMs ?? HIT_WINDOW_MS;
  }

  /** 记一次检索尝试；失败时按故障类型开冷却期。 */
  recordSearch(outcome: SearchOutcome): void {
    const now = this.now();
    const stats = this.statsOf(outcome.provider);
    stats.attempts += 1;
    stats.totalLatencyMs += Math.max(0, outcome.latencyMs);

    if (outcome.error !== undefined) {
      const cooldown = cooldownFor(outcome.error);
      if (cooldown > 0) {stats.cooldownUntil = Math.max(stats.cooldownUntil, now + cooldown);}
      return;
    }

    stats.cooldownUntil = 0;
    if (outcome.sources.length === 0) {return;}
    stats.nonEmpty += 1;

    const attemptId = this.nextAttemptId;
    this.nextAttemptId += 1;
    for (const source of outcome.sources.slice(0, MAX_PENDING_PER_SEARCH)) {
      const key = urlKey(source);
      if (key !== undefined) {this.pending.push({ key, provider: outcome.provider, attemptId, at: now });}
    }
    this.pending = this.pending.slice(-MAX_PENDING_SOURCES);
  }

  /**
   * 记一次成功抓取，把功劳记给给出该 URL 的那家后端。
   *
   * 只认归因窗口内最近的那次检索，且一次检索最多记一次命中——否则一次抓回多个 URL
   * 会把同一家重复加分。
   */
  recordFetch(urls: readonly string[]): void {
    const now = this.now();
    this.prune(now);
    for (const url of urls) {
      const key = urlKey(url);
      if (key === undefined) {continue;}
      for (let index = this.pending.length - 1; index >= 0; index -= 1) {
        const entry = this.pending[index];
        if (entry === undefined || entry.key !== key) {continue;}
        this.statsOf(entry.provider).hits += 1;
        this.pending = this.pending.filter((item) => item.attemptId !== entry.attemptId && item.key !== key);
        return;
      }
    }
  }

  /** 未在冷却的后端，保持传入顺序。 */
  active(providers: readonly string[]): string[] {
    const now = this.now();
    return providers.filter((provider) => {
      const stats = this.stats.get(provider);
      return stats === undefined || stats.cooldownUntil <= now;
    });
  }

  /** 按评分排序；同分保持传入顺序。 */
  rank(providers: readonly string[]): string[] {
    return [...providers].sort((left, right) => this.score(right) - this.score(left));
  }

  private score(provider: string): number {
    const stats = this.stats.get(provider);
    if (stats === undefined) {return 0.5;}
    // 贝叶斯平滑：+1/+2 让零样本与单样本都停在中间，不被一次偶然带偏。
    const reliability = (stats.nonEmpty + 1) / (stats.attempts + 2);
    const hitRate = (stats.hits + 1) / (stats.attempts + 2);
    const averageLatency = stats.attempts === 0 ? 0 : stats.totalLatencyMs / stats.attempts;
    const speed = stats.attempts === 0 ? 0.5 : 1 / (1 + averageLatency / 2_000);
    return 0.5 * reliability + 0.3 * hitRate + 0.2 * speed;
  }

  private statsOf(provider: string): ProviderStats {
    let stats = this.stats.get(provider);
    if (stats === undefined) {
      stats = { attempts: 0, nonEmpty: 0, hits: 0, totalLatencyMs: 0, cooldownUntil: 0 };
      this.stats.set(provider, stats);
    }
    return stats;
  }

  private prune(now: number): void {
    this.pending = this.pending.filter((entry) => now - entry.at <= this.hitWindowMs);
  }
}
