/**
 * read-cap.ts —— "先按体积设防、再整读进内存"的统一闸门
 *
 * 读文件类工具（file-read / document-read / input-read）若不先 stat 就 readFile，
 * 巨型文件会直接撞死进程；三处曾各写各的 stat→比较→readFile。purpose 让报错
 * 指明是哪类上限（读取/解析），模型据此换工具或分片。
 *
 * 凭据名单不在这里：它管读、写与内容搜索三侧，住在 secret-path.ts。
 */
import { readFile, stat } from 'node:fs/promises';
import { formatBytes } from '../../../utils/format.js';

/** 读文件类工具整读进内存的缺省上限（MB）：file-read / input-read / document-read 共用，避免三份 50 漂移。 */
export const DEFAULT_MAX_FILE_MB = 50;

/** maxFileMb 选项 → 字节上限；缺省用 DEFAULT_MAX_FILE_MB。MB→字节的换算只此一处。 */
export function maxFileBytesFromMb(maxFileMb: number | undefined): number {
  return (maxFileMb ?? DEFAULT_MAX_FILE_MB) * 1024 * 1024;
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
