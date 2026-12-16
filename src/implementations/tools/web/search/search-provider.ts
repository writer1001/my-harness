/**
 * search-provider.ts —— 检索能力的接口定义
 *
 * 这是能力三元组里的"定义"一角：本文件只有接口与规范化结果类型，不掺实现。提供
 * 那一角是具体后端，消费那一角是检索工具，后者只依赖这个接口，不感知对面是谁。
 *
 * 分开的收益在后端替换上：新增一家供应商只需再写一个实现接口的文件并在工厂登记，
 * 消费者和模型侧的契约一个字都不用改。规范化结果是后端无关的中间表示，各家字段命名
 * 的差异在实现那一侧就地消化。
 */

/** 单条规范化检索结果（后端无关的中间表示）。 */
export interface SearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;         // 摘要
  readonly publishedDate?: string;  // 后端有才有
}

/** 一次检索的规范化结果。 */
export interface SearchProviderResult {
  readonly query: string;                    // 原文查询词，回显用
  readonly results: readonly SearchResultItem[];
  readonly answer?: string;                  // 后端整段 AI 摘要（Tavily 支持时为可选项）
  /** 实际交回结果的后端名（链式装配才有）：多家轮询时"哪一家答的"是可复盘的事实。 */
  readonly source?: string;
}

/** 传给 provider.search 的选项。 */
export interface SearchProviderOptions {
  readonly maxResults: number;   // 期望返回条数
  readonly signal?: AbortSignal; // 外部取消信号；缺省时 provider 用自身超时
  /**
   * 本次调用的绝对截止（毫秒时间戳，来自循环的工具硬顶/剩余预算）。
   * 链式后端靠它决定"还剩多少时间、够不够再试下一家"；单后端忽略即可（信号已兜住超时）。
   */
  readonly deadlineAtMs?: number;
}

/**
 * 检索后端契约。
 * 职责边界：provider 只做"搜索 + 结果规范化"，不做面向模型的文本排版（排版归 SearchTool）。
 */
export interface SearchProvider {
  readonly name: string;
  search(query: string, options: SearchProviderOptions): Promise<SearchProviderResult>;
}
