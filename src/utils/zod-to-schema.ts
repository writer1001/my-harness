/**
 * zod-to-schema.ts —— 把 Zod schema 转成模型可接受的 JSON Schema
 * 即，将运行时类型校验器，变成发给模型的参数说明书
 *
 * 解决的问题：工具既要"给模型声明参数形状"，又要"运行时校验参数"。
 * 两份若分开手写会脱节，故只写 Zod，由 Zod 派生出声明，校验与声明同源。
 * 要剥掉厂商拒绝的东西：顶层 $schema、所有层级的 propertyNames。
 */
import { z } from 'zod';
import type { JSONSchema } from '../types/index.js';

export function zodSchemaToToolParameters(schema: z.ZodType): JSONSchema {
  // z.toJSONSchema 产出带 $schema 的对象；解构时把 $schema 改名剥掉（_ 开头表"不用"）。
  // io:'input' 表示"按输入形状描述"（可选/有默认值的字段按模型须提供的格式声明）。
  const { $schema: _dialect, ...parameters } = z.toJSONSchema(schema, {
    target: 'draft-7', // DeepSeek/OpenAI 兼容的方言版本
    io: 'input',
  });

  // 递归删除 propertyNames（严格校验器会以 400 拒绝它）。
  return stripUnsupportedKeywords(parameters) as JSONSchema;
}

/**
 * 递归删除 tool-schema 校验器不接受的属性。
 * 为什么递归：propertyNames 可能出现在任意嵌套层级，简单顶层过滤不够。
 */
function stripUnsupportedKeywords(node: unknown): unknown {
  // 数组：逐元素递归。
  if (Array.isArray(node)) {
    return node.map(stripUnsupportedKeywords);
  }
  // 基本类型/null：已到叶子，直接返回。
  if (typeof node !== 'object' || node === null) {
    return node;
  }
  // 普通对象：滤掉 propertyNames 键，值继续递归。
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => key !== 'propertyNames')
      .map(([key, value]) => [key, stripUnsupportedKeywords(value)]),
  );
}
