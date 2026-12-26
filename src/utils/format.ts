/**
 * format.ts —— 人类可读数值的统一格式化
 *
 * 字节体量若散落多处会有不同写法（KB/MB 分隔符与小数位各异），回喂文本与终端播报
 * 共用一把尺，模型和人都不会看到同一项目里的两种口径。
 */
import type { TokenUsage } from '../types/index.js';

/** 字节数 → 人话体量：B / KB / MB / GB，十进制一档一位小数。 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) {return `${bytes} B`;}
  const kb = bytes / 1024;
  if (kb < 1024) {return `${kb.toFixed(1)} KB`;}
  const mb = kb / 1024;
  if (mb < 1024) {return `${mb.toFixed(1)} MB`;}
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** 数值 → 短格式：1234 → 1.2k，2000000 → 2.0M（面板列宽用；CLI 播报另有同语义的本地实现）。 */
export function formatTokens(n: number): string {
  if (n < 1_000) {return String(n);}
  if (n < 1_000_000) {return `${(n / 1_000).toFixed(1)}k`;}
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** 无量纲计数（消息条数、字符数、记录数）与 token 共用同一把尺，避免两种口径。 */
export const formatCount = formatTokens;

/**
 * 缓存命中率 → 百分比文本；厂商未报命中数时返回缺席。
 * 分母用 promptTokens（命中数是它的子集）；分母为 0 时不捏造 0%，直接缺席。
 * 三个呈现面（终端 / 面板 / trace）共用这一口径，避免同一份用量出现三种算法。
 */
export function cacheHitText(usage: TokenUsage | undefined): string | undefined {
  const cached = usage?.cachedTokens;
  if (cached === undefined || usage === undefined || usage.promptTokens <= 0) {return undefined;}
  const rate = Math.min(100, Math.round((cached / usage.promptTokens) * 100));
  return `缓存命中 ${rate}% (${formatTokens(cached)})`;
}

/**
 * 缓存写入量 → 短文本；只在方言上报"创建缓存"的 token 数时出现。
 * 与命中率并列看才有意义：写入要付溢价，命中率低时这段开销可能白花。
 */
export function cacheWriteText(usage: TokenUsage | undefined): string | undefined {
  const created = usage?.cacheCreationTokens;
  if (created === undefined || created <= 0) {return undefined;}
  return `缓存写入 ${formatTokens(created)}`;
}
