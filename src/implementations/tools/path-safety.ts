/**
 * path-safety.ts —— 文件工具共用的路径安全校验
 *
 * 三个文件工具（write / read / input-read）面对不可信的模型输入，都须守住
 * 「相对名 + 目录内」两道护栏。抽此共用函数，保证规则单一、不三处漂移。
 */
import { resolve, sep } from 'node:path';
import { z } from 'zod';

/** 相对文件名安全 schema：拒绝绝对路径 / 盘符 / ".." / NUL。 */
export function safeRelativeFilename(describeText: string) {
  return z
    .string()
    .min(1)
    .describe(describeText)
    .refine((name) => !name.startsWith('/'), 'filename must be relative, not an absolute path')
    .refine((name) => !/^[A-Za-z]:/.test(name), 'filename must not contain a Windows drive prefix')
    .refine((name) => !name.split(/[\\/]/).includes('..'), 'filename must not contain ".." segments')
    .refine((name) => !name.includes('\0'), 'filename must not contain NUL bytes');
}

/**
 * 把相对文件名解析到 baseDir 内；越界返回 undefined。
 * 这是 Zod 规则之外的第二道核对，防特殊字符把路径解析出目录。
 */
export function resolveWithin(baseDir: string, filename: string): string | undefined {
  const target = resolve(baseDir, filename);
  return target.startsWith(`${baseDir}${sep}`) ? target : undefined;
}
