/**
 * search-provider.ts —— 检索能力的"服务定义"（能力三元组之"定义"）
 *
 * 三元组：
 *   服务定义 = 这个文件（SearchProvider 接口 + 规范化结果类型）
 *   服务提供 = duckduckgo-provider / tavily-provider（各实现该接口）
 *   消费者   = search-tool（只依赖接口，不感知后端是谁）
 *
 * 好处：新增后端只加一个"服务提供"文件，消费者和模型侧契约都不动。
 */

/** 可选后端标识符。 */
export type SearchProviderName = 'duckduckgo' | 'tavily';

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
}

/** 传给 provider.search 的选项。 */
export interface SearchProviderOptions {
  readonly maxResults: number;   // 期望返回条数
  readonly signal?: AbortSignal; // 外部取消信号；缺省时 provider 用自身超时
}

/**
 * 检索后端契约。
 * 职责边界：provider 只做"搜索 + 结果规范化"，不做面向模型的文本排版（排版归 SearchTool）。
 */
export interface SearchProvider {
  readonly name: string;
  search(query: string, options: SearchProviderOptions): Promise<SearchProviderResult>;
}
