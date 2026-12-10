/**
 * redact.ts —— 凭据卫生：产物、轨迹、结果块三处共用的最后一道过滤
 *
 * 平台明令 --key 不得出现在输出、日志、轨迹里。最稳的做法不是"别写它"，而是
 * 任何离开本进程的文字都过一遍替换：模型转述、报错回显、工具输出里的意外引用
 * 都拦得住（比如模型跑了 `ps`，argv 里的 key 就进了工具结果）。
 * 短串（<3 字符）不参与替换——否则调试用的假 key 会把正文啃得没法看。
 */

/** 收集有效的待隐藏值（去空、去短、去重）。 */
export function secretValues(values: readonly (string | undefined)[]): readonly string[] {
  const kept = values.filter((value): value is string => typeof value === 'string' && value.length >= 3);
  return [...new Set(kept)];
}

/** 把文本中出现的所有敏感值替换为占位符。 */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {out = out.replaceAll(secret, '[REDACTED]');}
  return out;
}
