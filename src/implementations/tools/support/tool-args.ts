/**
 * tool-args.ts —— 工具参数校验的统一入口
 *
 * 每个工具都要在干活前用 Zod 校验模型给的不可信参数，失败回喂
 * "Invalid arguments: <原因>"。这段样板曾复制在全部 17 个工具里；
 * 集中一处后，失败契约（前缀与格式）保证不会漂移。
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
