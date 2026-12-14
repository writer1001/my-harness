/**
 * paging.ts —— 列表页的分页契约
 *
 * 会话/产物/缓存三类列表都是"全量重读 → 筛选 → 切页"，自用规模下不建索引；分页只此一份实现。
 */

/** 分页/筛选的统一参数与结果（全走 query 参数，无 JS 也能翻页筛选）。 */
export interface PageQuery {
  readonly q?: string | undefined;
  readonly page?: number | undefined;
}

export interface Paged<T> {
  readonly rows: readonly T[];
  readonly total: number;
  readonly page: number;   // 1 起
  readonly pages: number;
  readonly facets?: Record<string, readonly string[]>;  // 筛选项（来自未过滤全集）
}

export function paginate<T>(all: readonly T[], query: PageQuery, size: number): Paged<T> {
  const pages = Math.max(1, Math.ceil(all.length / size));
  const page = Math.min(Math.max(1, query.page ?? 1), pages);
  return { rows: all.slice((page - 1) * size, page * size), total: all.length, page, pages };
}
