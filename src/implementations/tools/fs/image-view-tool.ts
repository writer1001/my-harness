/**
 * image-view-tool.ts —— 把本地图片转成模型可读的视觉输入
 *
 * 项目的取回链路能下载图片，但没有 OCR；图片里的文字、榜单、曲线只能由多模态模型直接看。
 * 本工具把项目内（或已下载到项目内的）图片按魔数识别格式、校验体积，再以 base64 附件
 * 返回给循环——循环把它转成内联图片消息交给模型，trace 随 run 事件一起落盘。
 * 无视觉能力的后端看到的是尺寸与格式的文字说明，不会静默丢图。
 */
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { formatBytes } from '../../../utils/format.js';
import { projectRoot } from '../../../utils/project-root.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { safeRelativeFilename, withinRoot } from '../support/path-safety.js';
import { parseToolArgs } from '../support/tool-args.js';

/** 单图默认上限 2 MiB；base64 膨胀约 1/3，进上下文后仍可控。 */
export const DEFAULT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/** 硬顶，防止模型把 max_bytes 拉到内存与 trace 都吃不下的量级。 */
export const HARD_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

export const imageViewParameters = z.object({
  filename: safeRelativeFilename('项目内图片文件的相对路径，如 "output/weibo-rank.png"'),
  max_bytes: z.number().int().min(1).max(HARD_IMAGE_MAX_BYTES).optional(),
});

export type ImageViewArgs = z.infer<typeof imageViewParameters>;

export interface ImageViewToolOptions {
  readonly root?: string;
  readonly maxBytes?: number;
}

/** 按魔数认格式，不信任扩展名——下载产物常以无后缀或错误后缀落盘。 */
function detectImageType(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {return 'image/png';}
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {return 'image/jpeg';}
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) {return 'image/gif';}
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {return 'image/webp';}
  return undefined;
}

export class ImageViewTool implements Tool {
  readonly name = 'image-view';
  readonly concurrency = 'parallel' as const;
  readonly description = '读取项目内的图片文件并把画面交给模型直接查看（用于榜单长图、折线图、截图中的文字）。仅支持 PNG/JPEG/GIF/WebP，单图缺省上限 2 MiB。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(imageViewParameters);

  private readonly root: string;
  private readonly defaultMaxBytes: number;

  constructor(options: ImageViewToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
    this.defaultMaxBytes = Math.min(options.maxBytes ?? DEFAULT_IMAGE_MAX_BYTES, HARD_IMAGE_MAX_BYTES);
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(imageViewParameters, args);
    if (!parsed.ok) {return parsed;}
    const { filename } = parsed.data;
    const limit = Math.min(parsed.data.max_bytes ?? this.defaultMaxBytes, HARD_IMAGE_MAX_BYTES);

    const loc = withinRoot(this.root, filename);
    if (!loc.ok) {return loc;}
    const info = await stat(loc.target).catch(() => undefined);
    if (info === undefined) {return { ok: false, error: `文件不存在：${filename}`, errorKind: 'not-found' }; }
    if (!info.isFile()) {return { ok: false, error: `不是文件：${filename}`, errorKind: 'not-found' }; }
    if (info.size > limit) {
      return { ok: false, error: `图片 ${formatBytes(info.size)} 超过上限 ${formatBytes(limit)}；可缩小图片或增大 max_bytes（硬顶 ${formatBytes(HARD_IMAGE_MAX_BYTES)}）`, errorKind: 'size' };
    }
    const buf = await readFile(loc.target);
    const mediaType = detectImageType(buf);
    if (mediaType === undefined) {
      return { ok: false, error: `不是支持的图片格式（PNG/JPEG/GIF/WebP）：${filename}；若是 PDF 请改用 document-read`, errorKind: 'binary' };
    }
    return {
      ok: true,
      data: `[image-view] ${filename} · ${mediaType} · ${formatBytes(info.size)}（画面已作为图片附件附在紧随其后的消息中）`,
      images: [{ mediaType, data: buf.toString('base64') }],
    };
  }
}
