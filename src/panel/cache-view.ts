/**
 * cache-view.ts —— 缓存视图（列条目、看单条、单删、清空）
 *
 * 只做 ResponseCache 的呈现装配，缓存本体与淘汰策略住 implementations/cache。
 */
import { HOUR_MS } from '../config/loader.js';
import { ResponseCache } from '../implementations/cache/index.js';
import type { PanelContext } from './context.js';
import { paginate, type PageQuery, type Paged } from './paging.js';

export interface CacheRow {
  readonly key: string;
  readonly label: string;
  readonly storedAt: number;
  readonly expiresAt: number;
  readonly bytes: number;
  readonly fresh: boolean;
}

/** 缓存"时间点"筛选窗口：写入时刻距现在多久以内（比"新鲜/过期"的状态筛更贴近意图）。 */
const SINCE_MS: Readonly<Record<string, number>> = {
  '1h': HOUR_MS, '6h': 6 * HOUR_MS, '24h': 24 * HOUR_MS, '7d': 7 * 24 * HOUR_MS,
};

export async function queryCache(ctx: PanelContext, query: PageQuery & { since?: string | undefined }): Promise<Paged<CacheRow>> {
  const all = await new ResponseCache(ctx.cache).list();
  const needle = query.q?.trim().toLowerCase() ?? '';
  const windowMs = query.since !== undefined ? SINCE_MS[query.since] : undefined;
  const floor = windowMs !== undefined ? Date.now() - windowMs : undefined;
  const matched = all.filter((r) => {
    if (floor !== undefined && r.storedAt < floor) {return false;}
    return needle === '' || r.label.toLowerCase().includes(needle);
  });
  return paginate(matched, query, 25);
}

export async function cacheEntry(ctx: PanelContext, key: string) {
  return new ResponseCache(ctx.cache).raw(key);
}

export async function cacheClear(ctx: PanelContext): Promise<number> {
  return new ResponseCache(ctx.cache).clear();
}

export async function cacheRemoveOne(ctx: PanelContext, key: string): Promise<boolean> {
  return new ResponseCache(ctx.cache).remove(key);
}
