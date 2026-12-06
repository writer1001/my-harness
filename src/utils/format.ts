/**
 * format.ts —— 人类可读数值的统一格式化
 *
 * 字节体量此前有四种写法（KB/MB 分隔符与小数位各异），回喂文本与终端播报
 * 共用一把尺，模型和人都不会看到同一项目里的两种口径。
 */

/** 字节数 → 人话体量：B / KB / MB / GB，十进制一档一位小数。 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) {return `${bytes} B`;}
  const kb = bytes / 1024;
  if (kb < 1024) {return `${kb.toFixed(1)} KB`;}
  const mb = kb / 1024;
  if (mb < 1024) {return `${mb.toFixed(1)} MB`;}
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** token 数 → 短格式：1234 → 1.2k，2000000 → 2.0M（面板列宽用；CLI 播报另有同语义的本地实现）。 */
export function formatTokens(n: number): string {
  if (n < 1_000) {return String(n);}
  if (n < 1_000_000) {return `${(n / 1_000).toFixed(1)}k`;}
  return `${(n / 1_000_000).toFixed(1)}M`;
}
