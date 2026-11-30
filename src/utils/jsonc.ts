/**
 * jsonc.ts —— 解析 JSONC（允许 // 注释、块注释、尾逗号）
 *
 * 配置文件是给人看/改的，允许写注释更友好。解析成功返回 unknown，
 * 形状仍由各处 Zod schema 校验；语法错误抛带提示的异常。
 */
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';

export function parseJsonc(text: string): unknown {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors);
  if (errors.length > 0) {
    const first = errors[0];
    const reason = first !== undefined ? printParseErrorCode(first.error) : '未知错误';
    throw new Error(`JSON 解析错误: ${reason}`);
  }
  return value;
}
