/**
 * cache.ts —— 已解析响应缓存的形状契约。
 *
 * config/loader 把用户配置（小时/MB 等人类单位）解析成运行时单位（毫秒/字节、
 * 绝对目录）后即此形状；ResponseCache 只消费解析结果。声明在契约层，使
 * config 与 implementations 都向下单向依赖，不再互相引用。
 */
export interface CacheConfig {
  /** Read existing responses without writing or refreshing shared entries. */
  readonly readOnly?: boolean;
  readonly enabled: boolean;
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly dir: string;
}
