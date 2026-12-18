/**
 * call-budget.ts —— 单题内的高成本调用配额
 *
 * 解决的问题：软截止只在"时间用完"时拦住模型，而模型在时间还剩一半时就可能已经把
 * 同一个来源翻来覆去抓了七八遍——额度烧完了，题目却没做完。配额把"够用了"这件事
 * 提前告诉模型，并让工具自己拒绝执行，不依赖模型自觉。
 *
 * 为什么由工具拒绝而不是只在提示词里写"最多抓两次"：提示词是软的，模型在证据不足时
 * 会突破它；工具层的拒绝是硬的，且回执里能带上"已经用了几次、现在该做什么"。
 *
 * 计数按实例存（工具实例常驻、跨调用累积），题内有效；跨题自然归零。
 */

/** 回执前缀：模型据此识别"这不是失败，是额度用完了"。 */
const BUDGET_PREFIX = '[budget]';

export interface CallBudgetOptions {
  /** 配额上限；<=0 表示不限（退回纯软截止）。 */
  readonly limit: number;
  /** 动作名，进回执文案（如"抓取"）。 */
  readonly action: string;
  /** 建议的下一步，进回执文案（如"用已有证据作答"）。 */
  readonly advice: string;
}

/** 配额用尽时的回执文案：说清用了多少、现在该做什么。 */
export function budgetNotice(action: string, limit: number, advice: string): string {
  return `${BUDGET_PREFIX} 本题${action}已用满 ${limit} 次配额。请立即${advice}，不要再调用本工具。`;
}

/**
 * 单题内的高成本调用计数器。
 *
 * 未到上限时什么都不做（调用方照常执行）；到上限后 {@link exhausted} 返回回执文案，
 * 调用方应直接交回这句话而不发起真实请求。
 */
export class CallBudget {
  private readonly limit: number;
  private readonly action: string;
  private readonly advice: string;
  private used = 0;

  constructor(options: CallBudgetOptions) {
    this.limit = options.limit;
    this.action = options.action;
    this.advice = options.advice;
  }

  /** 是否已无额度（未设上限时恒为 false）。 */
  exhausted(): boolean {
    return this.limit > 0 && this.used >= this.limit;
  }

  /** 记一次实际发起的调用。 */
  consume(): void {
    this.used += 1;
  }

  /** 已用次数（诊断用）。 */
  get count(): number {
    return this.used;
  }

  /** 配额用尽时的回执；未用尽返回 undefined。 */
  notice(): string | undefined {
    return this.exhausted() ? budgetNotice(this.action, this.limit, this.advice) : undefined;
  }
}
