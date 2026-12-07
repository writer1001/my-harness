/**
 * tool-args.ts —— 工具参数校验的统一入口
 *
 * 模型给的参数不可信，形状必须在执行入口用 Zod 校验一次；
 * 失败回喂一句 Invalid arguments 加原因，供模型自纠。
 * 这段样板曾在每个工具里各写一份，集中一处后失败契约不再漂移。
 * 返回形状与 ToolResult 的失败分支结构一致，调用方可 `return parsed` 直接回喂。
 */
import type { z } from 'zod';

export type ParsedArgs<TData> =
  | { readonly ok: true; readonly data: TData }
  | { readonly ok: false; readonly error: string };

export function parseToolArgs<S extends z.ZodType>(schema: S, args: unknown): ParsedArgs<z.infer<S>> {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };}
  return { ok: true, data: parsed.data };
}
