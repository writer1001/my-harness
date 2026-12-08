/**
 * read-cap.ts —— "先按体积设防、再整读进内存"的统一闸门
 *
 * 读文件类工具（file-read / document-read / input-read）若不先 stat 就 readFile，
 * 巨型文件会直接撞死进程；三处曾各写各的 stat→比较→readFile。purpose 让报错
 * 指明是哪类上限（读取/解析），模型据此换工具或分片。
 */
import { readFile, stat } from 'node:fs/promises';
import { formatBytes } from '../../../utils/format.js';

/**
 * 凭据文件名单（归一化后的相对路径）：config.json、.env 家族、cookies 类登录态。
 * 这些文件一旦进窗口，密钥明文就会随请求发给服务商并永久落 trace——白名单拦不住
 * 模型从正当工具里读它们，只能在读入口拉黑。面板文件路由另有顶层白名单，两头各守各的。
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /^config\.json$/i,
  /(^|\/)\.env([./]|$)/i,
  /(^|\/)cookies[^/]*\.txt$/i,
];

/** 命中名单时给模型的拒读文案（同一路径反复问也不松口）；不命中返回 undefined。 */
export function secretReadNote(relPath: string): string | undefined {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  return SECRET_PATTERNS.some((pattern) => pattern.test(normalized))
    ? `File Error: "${normalized}" 含凭据，框架不读——读入窗口会把密钥明文发给服务商并永久落 trace；需要时请用户自行查看`
    : undefined;
}

export async function readCapped(
  path: string,
  maxBytes: number,
  purpose: string,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; error: string }> {
  try {
    const info = await stat(path);
    if (info.size > maxBytes) {
      return { ok: false, error: `File Error: 超过${purpose}上限 ${formatBytes(maxBytes)}（文件 ${formatBytes(info.size)}），拒绝读入内存` };
    }
    return { ok: true, buffer: await readFile(path) };
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `File Error: ${reason}` };
  }
}
