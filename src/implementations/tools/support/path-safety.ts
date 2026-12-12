/**
 * path-safety.ts —— 路径类工具共用的安全闸门
 *
 * 所有碰路径的入口都要守住两道护栏：先拒绝绝对路径、盘符、上级目录段与空字节这类
 * 明显恶意形式，再对解析结果二次核对它确实落在允许目录内。只信第一道会被特殊字符
 * 绕过，两道都过才有"成品闸门"可依赖。目录参数另允许指向自身，文件参数不允许。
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
  // 基准目录自己也要归一：传相对路径时（"."、"output"）不归一会让下面的前缀比对恒假，
  // 表现为"所有合法路径都被判越界"——错得彻底反而好查，但这是无谓的坑。
  const base = resolve(baseDir);
  const target = resolve(base, filename);
  return target.startsWith(`${base}${sep}`) ? target : undefined;
}

/**
 * 目录参数的解析：同 resolveWithin，但允许"指向目录本身"的写法（. / ./ / 空）。
 * 文件类工具（write/read/input-read）不得用它：`.` 作为文件名是非法目标。
 */
export function resolveDirWithin(baseDir: string, dir: string | undefined): string | undefined {
  const base = resolve(baseDir);
  if (dir === undefined || dir === '') {return base;}
  if (resolve(base, dir) === base) {return base;} // 归约后等于根："."、"src/.." 等
  return resolveWithin(base, dir);
}

/**
 * "解析 + 越界拒绝"的成品闸门：失败分支与 ToolResult 结构一致，调用方可直接 return。
 * 各工具原先手写 resolveWithin→undefined→同款报错的样板，收拢到此保证口径统一。
 */
export function withinRoot(root: string, filename: string): { ok: true; target: string } | { ok: false; error: string } {
  const target = resolveWithin(root, filename);
  if (target === undefined) {return { ok: false, error: `Invalid arguments: "${filename}" 越出了项目根目录` };}
  return { ok: true, target };
}

/** 目录参数版闸门："."/省略合法（语义同 resolveDirWithin）。 */
export function withinRootDir(root: string, dir: string | undefined): { ok: true; target: string } | { ok: false; error: string } {
  const target = resolveDirWithin(root, dir);
  if (target === undefined) {return { ok: false, error: `Invalid arguments: "${dir ?? ''}" 越出了项目根目录` };}
  return { ok: true, target };
}
