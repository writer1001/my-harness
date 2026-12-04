/**
 * path-safety.ts —— 路径类工具共用的路径安全校验
 *
 * 面对不可信的模型输入，所有碰路径的工具（write / read / input-read / list-dir /
 * search-file / shell 的 cwd）都须守住「相对名 + 目录内」两道护栏。
 * 抽此共用，保证规则单一、不在多处漂移。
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

/**
 * 目录参数的解析：同 resolveWithin，但允许"指向目录本身"的写法（. / ./ / 空）。
 * 文件类工具（write/read/input-read）不得用它：`.` 作为文件名是非法目标。
 */
export function resolveDirWithin(baseDir: string, dir: string | undefined): string | undefined {
  if (dir === undefined || dir === '') {return baseDir;}
  if (resolve(baseDir, dir) === baseDir) {return baseDir;} // 归约后等于根："."、"src/.." 等
  return resolveWithin(baseDir, dir);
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
