/**
 * fallback-provider.ts —— 按优先级依次尝试多家检索后端
 *
 * 要解决的问题很具体：限时评测里"检索挂了一次"不等于"这道题做不完"。web-search 若只有一个
 * 后端，Tavily 额度用尽、被限流或返回 0 条时，工具直接把错误交回模型，模型通常再重试一次——
 * 两轮就没了。多家轮询把"单点故障"降级成"换一家继续"。
 *
 * 三条纪律：
 * - **成功才停**：抛错与"0 条结果"都算这家没帮上忙（空结果对模型无用，与失败等价）。
 * - **预算优先于轮询**：每家的尝试时间取 min(单家上限, 剩余预算)。剩余不足一个最小尝试就整体
 *   收手，而不是"再试一家然后一起被超时掐掉"——评测里单次工具调用被硬顶封顶，链尾那几次
 *   则无法在时限内完成，不应发起。
 * - **外部取消不吞**：调用方的信号已触发就不再换下一家，直接把取消交回上层。
 *
 * 失败原因逐家留下并拼进最终错误：只说"搜索失败"无法区分"没网"与"额度用尽"，而这两件事的
 * 处置完全不同（前者重试无用，后者该换配置）。
 */
import { aborted } from '../../../../utils/abort.js';
import { proxyHint } from '../../../../utils/net-error.js';
import { sleep } from '../../../../utils/sleep.js';
import type { SearchRouter } from './search-router.js';
import type {
  SearchProvider,
  SearchProviderOptions,
  SearchProviderResult,
} from './search-provider.js';

/**
 * 出口级故障的文本特征：超时与连接失败。与"额度用尽/限流/键无效"这类该换家的错误相反，
 * 这几类错误通常出自所有后端共用的出站通路；继续轮换只会重复等待同一个故障。
 */
const EGRESS_FAILURE = /timeout|timed out|aborted due to|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network error/i;

function isEgressFailure(error: unknown): boolean {
  if (!(error instanceof Error)) {return false;}
  const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause;
  return EGRESS_FAILURE.test(`${error.name} ${error.message} ${cause?.code ?? ''} ${cause?.message ?? ''}`);
}

/** 连续出口故障达到阈值即判定通路不可用，不再轮换后端。 */
const EGRESS_STREAK_LIMIT = 2;
/** TLS 握手瞬断的同后端重试延迟与次数：代理节点偶发重置时，一次短重试能救回整次检索。 */
const TLS_RETRY_DELAY_MS = 300;
const TLS_RETRY_LIMIT = 1;
const TLS_TRANSIENT = /SSL_ERROR_SYSCALL|ECONNRESET|socket hang up|EPIPE|TLS|SSL|certificate|secure TLS connection/i;

function isTlsHandshakeFailure(error: unknown): boolean {
  if (!(error instanceof Error)) {return false;}
  const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause;
  return TLS_TRANSIENT.test(`${error.name} ${error.message} ${cause?.code ?? ''} ${cause?.message ?? ''}`);
}

/** 链上的一节：后端实例 + 这一家能给的时间上限。 */
export interface SearchBackend {
  readonly provider: SearchProvider;
  readonly timeoutMs?: number;
}

export interface FallbackSearchProviderOptions {
  readonly backends: readonly SearchBackend[];
  /** 单家尝试的缺省上限；运行时另有工具级硬顶，两者取紧的那个。 */
  readonly perBackendMs?: number;
  /** 降级播报口（不传则沉默）：换了几家、为什么换，是复盘要看的事实。 */
  readonly onFallback?: (text: string) => void;
  /** 会话级评分与冷却；不传则按固定顺序轮询，不记任何统计。 */
  readonly router?: SearchRouter;
}

/** 剩多少时间才算"还够再试一家"：低于此值开了也是被掐，不如直接把结论交回模型。 */
const MIN_ATTEMPT_MS = 1_500;
const DEFAULT_BACKEND_MS = 8_000;

export class FallbackSearchProvider implements SearchProvider {
  readonly name: string;

  private readonly backends: readonly SearchBackend[];
  private readonly perBackendMs: number;
  private readonly onFallback: ((text: string) => void) | undefined;
  private readonly router: SearchRouter | undefined;

  constructor(options: FallbackSearchProviderOptions) {
    const usable = options.backends.filter((b) => b.provider !== undefined);
    if (usable.length === 0) {throw new Error('FallbackSearchProvider：至少需要一个可用检索后端');}
    this.backends = usable;
    this.perBackendMs = options.perBackendMs ?? DEFAULT_BACKEND_MS;
    this.onFallback = options.onFallback;
    this.router = options.router;
    // 名字进日志与诊断：单一后端时沿用它的名字，链才报"serper→tavily"这样的实际形态。
    this.name = usable.length === 1 ? (usable[0]?.provider.name ?? 'search') : usable.map((b) => b.provider.name).join('→');
  }

  /** 实际会试哪几家（按优先级）：工厂据此在配置层判断"要不要建这条链"。 */
  order(): readonly string[] {return this.backends.map((b) => b.provider.name);}

  /**
   * 本次要试的顺序：未冷却的按评分重排。
   * 全在冷却时退回原顺序——冷却是"暂时别先试它"，不是"永久禁用"，
   * 题内把它彻底排空会变成无后端可用。
   */
  private ordered(): readonly SearchBackend[] {
    if (this.router === undefined || this.backends.length === 1) {return this.backends;}
    const names = this.backends.map((b) => b.provider.name);
    const active = this.router.active(names);
    const chosen = active.length === 0 ? names : this.router.rank(active);
    const byName = new Map(this.backends.map((b) => [b.provider.name, b]));
    return chosen.map((name) => byName.get(name)).filter((b): b is SearchBackend => b !== undefined);
  }

  async search(query: string, options: SearchProviderOptions): Promise<SearchProviderResult> {
    const failures: string[] = [];
    let egressStreak = 0;
    const chain = this.ordered();
    for (const [index, backend] of chain.entries()) {
      // 连续出口故障已达阈值：再换一家也是同一条坏路，提前收手（省一个完整超时窗口）。
      if (egressStreak >= EGRESS_STREAK_LIMIT) {
        failures.push(`${backend.provider.name}：出口连续故障，未再尝试`);
        break;
      }
      const budget = this.attemptBudget(options.deadlineAtMs, backend.timeoutMs ?? this.perBackendMs);
      if (budget !== undefined && budget < MIN_ATTEMPT_MS) {
        failures.push(`${backend.provider.name}：剩余预算 ${Math.max(0, Math.round(budget))}ms 不足以再试一家`);
        break;
      }
      if (aborted(options.signal)) {throw new Error('检索已取消');}
      const started = Date.now();
      let finalError: unknown;
      for (let attempt = 0; attempt <= TLS_RETRY_LIMIT; attempt += 1) {
        const attemptBudget = attempt === 0
          ? budget
          : this.attemptBudget(options.deadlineAtMs, backend.timeoutMs ?? this.perBackendMs);
        try {
          const result = await backend.provider.search(query, this.attemptOptions(options, attemptBudget));
          // 记账用实际返回的 URL（归一化在 router 内做），含空结果：空结果也是这家的一次表现。
          this.router?.recordSearch({
            provider: backend.provider.name,
            sources: result.results.map((item) => item.url),
            latencyMs: Date.now() - started,
          });
          if (result.results.length > 0 || (result.answer !== undefined && result.answer.trim() !== '')) {
            if (index > 0) {this.onFallback?.(`检索降级到 ${backend.provider.name}（前面 ${index} 家未成）`);}
            return { ...result, source: backend.provider.name };
          }
          failures.push(`${backend.provider.name}：0 条结果`);
          finalError = undefined;
          break;
        } catch (error: unknown) {
          if (aborted(options.signal)) {throw error;} // 外层取消：不换家，原样交回
          const canRetry = attempt < TLS_RETRY_LIMIT && isTlsHandshakeFailure(error)
            && (attemptBudget === undefined || attemptBudget >= MIN_ATTEMPT_MS);
          if (canRetry) {
            this.onFallback?.(`${backend.provider.name} TLS 瞬断，重试一次`);
            await sleep(TLS_RETRY_DELAY_MS, options.signal);
            if (aborted(options.signal)) {throw error;}
            const nextBudget = this.attemptBudget(options.deadlineAtMs, backend.timeoutMs ?? this.perBackendMs);
            if (nextBudget !== undefined && nextBudget < MIN_ATTEMPT_MS) {finalError = error; break;}
            continue;
          }
          finalError = error;
          break;
        }
      }
      if (finalError !== undefined) {
        this.router?.recordSearch({
          provider: backend.provider.name, sources: [], latencyMs: Date.now() - started, error: finalError,
        });
        failures.push(`${backend.provider.name}：${finalError instanceof Error ? finalError.message : String(finalError)}`);
        egressStreak = isEgressFailure(finalError) ? egressStreak + 1 : 0;
      }
    }
    const egressDown = egressStreak >= EGRESS_STREAK_LIMIT;
    const hint = egressDown ? (proxyHint(new Error(failures.join(' '))) ?? '') : '';
    throw new Error(`检索全部失败（${this.name}${egressDown ? '，出口连续故障' : ''}）：${failures.join('；').slice(0, 400)}${hint === '' ? '' : ` · ${hint}`}`);
  }

  /** 这一家能给多久：单家上限与剩余预算取紧的那个；拿不到预算就只用自己的上限。 */
  private attemptBudget(deadlineAtMs: number | undefined, own: number): number | undefined {
    if (deadlineAtMs === undefined) {return own;}
    const left = deadlineAtMs - Date.now();
    return Math.min(own, left);
  }

  /**
   * 给下一家的选项：自己的时间帽 + 外层取消信号。
   * AbortSignal.timeout 与外部信号合并——任一触发即中断这次请求，不依赖后端自觉。
   */
  private attemptOptions(options: SearchProviderOptions, budgetMs: number | undefined): SearchProviderOptions {
    const timers = budgetMs !== undefined ? [AbortSignal.timeout(Math.max(1, Math.round(budgetMs)))] : [];
    const signals = [...timers, ...(options.signal !== undefined ? [options.signal] : [])];
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    return {
      maxResults: options.maxResults,
      ...(signal !== undefined ? { signal } : {}),
      // 下游不再需要绝对截止：本层已把它折成本次请求的超时信号。
    };
  }
}
