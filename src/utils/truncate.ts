/**
 * truncate.ts —— 超长文本回喂模型的统一截断
 *
 * 解决的问题："截断并标注超出量"这句话曾在 9 个工具里各写各的，措辞漂移
 * （"已截断"/"本页已截断"）。回喂给模型的提示行是契约，须单一来源。
 * maxChars <= 0 视为不截断（file-read 一类把 0 用作"读全量"的合法值）。
 */
export function truncateText(text: string, maxChars: number, label = '已截断'): string {
  if (maxChars <= 0 || text.length <= maxChars) {return text;}
  return text.slice(0, maxChars) + `\n[${label}，超出 ${text.length - maxChars} 字符]`;
}
