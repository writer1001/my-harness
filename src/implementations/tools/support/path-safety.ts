/**
 * path-safety.ts —— 路径类工具共用的安全闸门
 *
 * 所有碰路径的入口都要守住两道护栏：先拒绝绝对路径、盘符、上级目录段与空字节这类
 * 明显恶意形式，再对解析结果二次核对它确实落在允许目录内。只信第一道会被特殊字符
 * 绕过，两道都过才有"成品闸门"可依赖。目录参数另允许指向自身，文件参数不允许。
 */
import { realpathSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { z } from 'zod';

/**
 * 路径的真实形态：沿最深的存在段做 realpath，再把缺失的后缀按字面接回。
 *
 * 只做词法归一挡不住符号链接——目标可以是指向根外的链接，闸门会以为它仍在根内。
 * 逐段 realpath 同时覆盖三种形状：目标自身是链接、中间目录是链接、目标尚不存在（写入前）。
 * 缺失段本身不可能是链接（父目录不存在时子项也不存在），所以接到第一个存在段即可。
 */
function realPathOf(path: string): string {
  let cursor = path;
  const missing: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync.native(cursor), ...missing.reverse());
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {return path;} // 已到文件系统根，放弃归一
      missing.push(basename(cursor));
      cursor = parent;
    }
  }
}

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
  // 该错误会使所有合法路径被判越界，属于应当避免的配置问题。
  const base = resolve(baseDir);
  const target = resolve(base, filename);
  if (!target.startsWith(`${base}${sep}`)) {return undefined;}
  // 第二道核对用真实路径：符号链接可以把词法上在根内的路径指到根外。
  // 基准与目标的缺失段用同一算法归一，避免基准尚不存在时把合法路径误判为越界。
  const realBase = realPathOf(base);
  const realTarget = realPathOf(target);
  if (!realTarget.startsWith(`${realBase}${sep}`)) {return undefined;}
  return target;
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
