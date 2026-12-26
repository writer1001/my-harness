/**
 * breaker.ts —— 工具调用的三道熔断状态机
 *
 * 三道防线各管一种干耗，判据全部是调用与结果的结构事实，不依赖墙上时钟：
 * - 精确重复：同一调用签名连续得到相同结果指纹，短路原地打转。
 * - 同域墙：同一域名跨取回工具连续撞墙或抓到空壳，短路换工具重试同一堵墙。
 * - 域名调用预算：只数对同一域名发起过多少次取回，不看结果好坏，兜住"每次都有点东西
 *   却凑不成答案"的签名接口与慢站。
 *
 * 状态只活在一次运行里，所有时间参数由调用方传入，因此相同事件序列给出相同判定，
 * 便于离线测试与确定性重放。
 */
import { createHash } from 'node:crypto';
import type { ToolCall, ToolCallArguments, UnreachableSignal } from '../../types/index.js';

/** 熔断判据只读结果里这几个字段；ToolResult 是其结构子类型。 */
export interface BreakerResult {
  readonly ok: boolean;
  readonly data?: string;
  readonly error?: string;
  readonly unreachable?: UnreachableSignal | undefined;
}

/** 一道熔断的拦截结论：note 回喂模型，reason 进审计事件。 */
export interface BreakerBlock {
  readonly note: string;
  readonly reason: string;
}

interface RepeatMemo {
  readonly fingerprint: string;
  readonly count: number;
  readonly finishedAt: number;
  readonly startedAt: number;
}

interface WallStreak {
  readonly count: number;
  readonly finishedAt: number;
}

/** 同一调用连续得到相同结果的次数上限；达到后短路，避免模型在原地打转。 */
const REPEAT_LIMIT = 3;
/** 重复登记的时效；超时后重新计数，长会话里不会永久拦住同一调用。 */
const REPEAT_TTL_MS = 60_000;
/** TTL 量的是空闲间隔而非调用总时长：从上次结果回来，到本次发起之间的等待。 */
const REPEAT_IDLE_MS = REPEAT_TTL_MS;
/** 重复登记簿条目上限，超出逐出最旧的条目。 */
const REPEAT_MEMO_CAP = 200;

/** 同类无效抓取熔断：连续这么多次无效的取回通道结果后，短路下一次同类别调用。 */
const INVALID_FETCH_LIMIT = 3;
/**
 * 同一域名本轮累计调用预算：超过即拒并催收束。
 * 平台硬墙可能既不是 403 也不是空结果，而是每次都有点东西但凑不成答案；本计数不看成败，
 * 只数对同一域名开了多少次取回，到顶就换路或如实收束，把时间还给能答的题。
 * 纯本地工具与无 host 的调用不参与。
 */
const HOST_CALL_BUDGET = 8;
/** 参与同类无效熔断的取回类工具；纯本地工具不在此列。 */
const INVALID_FETCH_TOOLS = new Set(['web-fetch', 'web-render', 'site-crawl', 'platform-extract']);
/** 计入域名调用预算的工具：site-crawl 一次调用内部翻完多页，不参与计数。 */
const HOST_BUDGET_TOOLS = new Set(['web-fetch', 'web-render']);

/**
 * 硬失败中"换什么工具、换什么时间都是同一堵墙"的错误信号：与内容类失败分开计。
 * 渲染层的导航与取回失败同样计入墙，因为换时间重试也救不回。
 */
const WALL_FAILURE_RE = /\b403\b|\b404\b|\b429\b|\b50[023]\b|登录墙|风控|验证码|连接重置|CONNECTION_RESET|Bad Gateway|策略拒绝|不可达|unreachable|page navigating|Unable to retrieve content|net::ERR_|browser has been closed/i;

const INVALID_FETCH_ADVICE = '这堵墙已连续挡住多次取回，本次不再消耗抓取配额。'
  + '请立即换源（其他站点/搜索快照）或如实报不可核实；不要再用同一域名试别的工具，'
  + '也不要用频道定位、账号简介或常识猜测具体条目。已核实的部分事实照实写进答案，缺口如实标注。';
const HOST_BUDGET_ADVICE = '（本域名本轮已调用多次仍未得到可用结果，后续调用不再放行）'
  + '该来源大概率是平台硬墙或需签名接口。请立刻改用其他来源，或用已核实到的信息如实作答、标注缺口；不要再用同一域名试别的工具。';

/** 调用签名（工具名 + 参数），作为重复登记簿的键。 */
function callKey(name: string, args: ToolCallArguments): string {
  return `${name}|${JSON.stringify(args)}`;
}

/** 从工具调用参数里取目标 host；取不到返回 undefined（本地工具不参与按墙计数）。 */
function argumentHost(args: ToolCallArguments): string | undefined {
  const raw = args['url'] ?? args['target'];
  if (typeof raw !== 'string') {return undefined;}
  try {return new URL(raw).hostname.toLowerCase();} catch {return undefined;}
}

/** 结果指纹，用于区分"同一调用有新进展"与"原地打转"。 */
function resultFingerprint(result: BreakerResult): string {
  const text = result.ok ? result.data ?? '' : result.error ?? '';
  return createHash('sha256').update(`${result.ok ? 'ok' : 'err'}|${text}`).digest('hex').slice(0, 16);
}

/**
 * 识别"抓到了但没用"的结果。判据看结果里的换通道信号与极短正文，不看具体 URL，
 * 因此分页参数不同、页脚每次略有差异的重复抓取也能被连续计数。
 * 硬失败只认墙类错误；超时与其他网络抖动不算，那些换通道可能就好了。
 */
function isInvalidFetch(name: string, result: BreakerResult): boolean {
  if (!INVALID_FETCH_TOOLS.has(name)) {return false;}
  if (!result.ok) {return WALL_FAILURE_RE.test(result.error ?? '');}
  const data = result.data ?? '';
  if (/登录墙|风控\/验证码|请登录|登录后查看|无法核对具体条目/.test(data)) {return true;}
  if (/等待选择器 "[^"]+" 超时/.test(data)) {return true;}
  if (/可读性正文很短/.test(data)) {return true;}
  // web-render 的返回带 header 前缀；正文起点在 `\n---\n` 之后，量正文而非整串。
  const body = name === 'web-render' ? (data.split('\n---\n')[1] ?? '') : data;
  return body.length < 200;
}

/** 一次运行的工具熔断状态；实例不持有时钟，只持有当前运行的登记簿。 */
export class ToolBreaker {
  private readonly repeats = new Map<string, RepeatMemo>();
  private readonly invalidStreak = new Map<string, WallStreak>();
  private readonly hostCalls = new Map<string, number>();

  /** 执行前检查：返回被哪一道防线拦住，未拦住返回 undefined。 */
  block(call: ToolCall, now: number): BreakerBlock | undefined {
    const wallKey = argumentHost(call.arguments) ?? call.name;
    if (INVALID_FETCH_TOOLS.has(call.name)) {
      const streak = this.invalidStreak.get(wallKey);
      if (streak !== undefined && streak.count >= INVALID_FETCH_LIMIT && now - streak.finishedAt <= REPEAT_IDLE_MS) {
        return { note: `该域名（${wallKey}）${INVALID_FETCH_ADVICE}`, reason: '同一域名反复不可达' };
      }
      if (argumentHost(call.arguments) !== undefined && (this.hostCalls.get(wallKey) ?? 0) >= HOST_CALL_BUDGET) {
        return { note: `该域名（${wallKey}）${HOST_BUDGET_ADVICE}`, reason: '同一域名调用超预算' };
      }
    }
    const memo = this.repeats.get(callKey(call.name, call.arguments));
    if (memo !== undefined && now - memo.finishedAt <= REPEAT_IDLE_MS && memo.count >= REPEAT_LIMIT) {
      return {
        note: `Tool "${call.name}" 已连续返回相同结果，本次不再执行。请换用不同的参数或方法，或直接用已核实的信息作答。`,
        reason: '重复调用',
      };
    }
    return undefined;
  }

  /** 结果回来后更新三本登记簿；startedAt 是本次调用发起时刻，finishedAt 是结果回来时刻。 */
  record(call: ToolCall, result: BreakerResult, startedAt: number, finishedAt: number): void {
    const key = callKey(call.name, call.arguments);
    const memo = this.repeats.get(key);
    const idle = memo === undefined ? Infinity : startedAt - memo.finishedAt;
    const count = memo !== undefined && idle <= REPEAT_IDLE_MS && memo.fingerprint === resultFingerprint(result)
      ? memo.count + 1
      : 1;
    this.repeats.delete(key);
    this.repeats.set(key, { fingerprint: resultFingerprint(result), count, finishedAt, startedAt });
    while (this.repeats.size > REPEAT_MEMO_CAP) {
      const oldest = this.repeats.keys().next();
      if (oldest.done === true) {break;}
      this.repeats.delete(oldest.value);
    }

    const wallKey = (!result.ok && result.unreachable?.host) || argumentHost(call.arguments) || call.name;
    if (INVALID_FETCH_TOOLS.has(call.name)) {
      if (result.ok && !isInvalidFetch(call.name, result)) {
        this.invalidStreak.delete(wallKey);
      } else if (isInvalidFetch(call.name, result)) {
        const prev = this.invalidStreak.get(wallKey);
        this.invalidStreak.set(wallKey, { count: (prev?.count ?? 0) + 1, finishedAt });
      }
    }

    if (HOST_BUDGET_TOOLS.has(call.name)) {
      const host = (!result.ok && result.unreachable?.host) || argumentHost(call.arguments);
      if (host !== undefined) {this.hostCalls.set(host, (this.hostCalls.get(host) ?? 0) + 1);}
    }
  }
}
