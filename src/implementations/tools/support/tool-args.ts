/**
 * tool-args.ts —— 工具参数校验的统一入口
 *
 * 模型给的参数不可信，形状必须在执行入口用 Zod 校验一次；失败回喂一句 Invalid arguments
 * 加原因，供模型自纠。这段样板曾在每个工具里各写一份，集中一处后失败契约不再漂移。
 * 返回形状与 ToolResult 的失败分支结构一致，调用方可 `return parsed` 直接回喂。
 *
 * Zod 默认丢弃未声明的键——这在参数名拼错时是静默的：模型以为 maxResults 生效了，实际取
 * 的是缺省值，且永不报错。所以在常规校验之外多加一道顶层未知键检查，把"以为传了却没生效"
 * 变成显式回喂。只查顶层（嵌套对象交给 schema 自己），且仅对 ZodObject 生效（其余形状留宽容）。
 */
import { z } from 'zod';
import type { ZodType } from 'zod';

export type ParsedArgs<TData> =
  | { readonly ok: true; readonly data: TData }
  | { readonly ok: false; readonly error: string };

export function parseToolArgs<S extends ZodType>(schema: S, args: unknown): ParsedArgs<z.infer<S>> {
  const extras = unknownTopLevelKeys(schema, args);
  if (extras !== undefined) {
    return { ok: false, error: `Invalid arguments: 参数 ${extras.map((k) => `"${k}"`).join('、')} 未被此工具接受，请核对参数名` };
  }
  const parsed = schema.safeParse(args);
  if (!parsed.success) {return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };}
  return { ok: true, data: parsed.data };
}

/**
 * 顶层多出的、schema 未声明的键。命中返回键名清单，无命中（含非对象入参、非 ZodObject 形状、
 * 无多余键）返回 undefined。显式传 undefined 值的已知键不算多余（只比对键名）。
 */
function unknownTopLevelKeys(schema: ZodType, args: unknown): string[] | undefined {
  if (!(schema instanceof z.ZodObject)) {return undefined;}
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {return undefined;}
  const known = new Set(Object.keys(schema.shape));
  const extras = Object.keys(args).filter((key) => !known.has(key));
  return extras.length > 0 ? extras : undefined;
}
