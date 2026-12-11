/**
 * redact.ts —— 凭据卫生：产物、轨迹、结果块三处共用的最后一道过滤
 *
 * 平台明令 --key 不得出现在输出、日志、轨迹里。最稳的做法不是"别写它"，而是
 * 任何离开本进程的文字都过一遍替换：模型转述、报错回显、工具输出里的意外引用
 * 都拦得住（比如模型跑了 `ps`，argv 里的 key 就进了工具结果）。
 * 平台凭据无长度例外；不要在已序列化的 JSON 上替换。
 */

/** 收集有效的待隐藏值（去空、去重）。 */
export function secretValues(values: readonly (string | undefined)[]): readonly string[] {
  const kept = values.filter((value): value is string => typeof value === 'string' && value.length > 0);
  return [...new Set(kept)].sort((a, b) => b.length - a.length);
}

/** 把文本中出现的所有敏感值替换为占位符。 */
export function redact(text: string, secrets: readonly string[]): string {
  if (secrets.length === 0) {return text;}
  const pattern = secrets.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return text.replace(new RegExp(pattern, 'g'), '[REDACTED]');
}
