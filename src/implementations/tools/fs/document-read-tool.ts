/**
 * document-read-tool.ts —— 文档正文提取（PDF / DOCX → 纯文本）
 *
 * 作用：把"放进去的文件"变成模型能读的文本——期末"回答文件内容的问题"的主路径。
 * 与 file-read 的分工：file-read 读文本类源文件；本工具解**二进制文档**——
 * PDF 走 unpdf（pdf.js 的无头封装，逐页提取），DOCX 走 mammoth（抽正文文本）。
 * 输出带页界标记（`—— 第 n/N 页 ——`），模型回答时能指出内容在第几页。
 * 已知边界：扫描件 PDF（文字是图片）提不出内容，返回提示；老式 .doc 不支持（需转 docx）。
 */
import { extname, resolve } from 'node:path';
import { z } from 'zod';
import { extractText } from 'unpdf';
import { extractRawText } from 'mammoth';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { truncateText } from '../../../utils/truncate.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { safeRelativeFilename, withinRoot } from '../support/path-safety.js';
import { readCapped } from '../support/read-cap.js';
import { parseToolArgs } from '../support/tool-args.js';

export const documentReadParameters = z.object({
  filename: safeRelativeFilename('项目内文档的相对路径，如 "output/docs/report.pdf"'),
  max_chars: z.number().int().min(0).max(300_000).default(80_000).optional()
    .describe('返回正文最大字符数，默认 80000；超长请分文件处理'),
});

export type DocumentReadToolArgs = z.infer<typeof documentReadParameters>;

export interface DocumentReadToolOptions {
  readonly root?: string;
  readonly maxFileMb?: number; // 预检上限：解析需整读进内存，不设防则巨型"文档"直接撞死进程，默认 50
}

export class DocumentReadTool implements Tool {
  readonly name = 'document-read';
  readonly description =
    '提取 PDF / DOCX 的正文文本（PDF 保留页界标记），供回答文档内容的问题。'
    + '扫描件与老式 .doc 不支持；纯文本文件请直接用 file-read。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(documentReadParameters);

  private readonly root: string;
  private readonly maxFileBytes: number;

  constructor(options: DocumentReadToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
    this.maxFileBytes = (options.maxFileMb ?? 50) * 1024 * 1024;
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(documentReadParameters, args);
    if (!parsed.ok) {return parsed;}
    const { filename, max_chars = 80_000 } = parsed.data;

    const loc = withinRoot(this.root, filename);
    if (!loc.ok) {return loc;}

    const ext = extname(filename).toLowerCase();
    if (ext !== '.pdf' && ext !== '.docx') {
      return {
        ok: false,
        error: ext === '.doc'
          ? '不支持老式 .doc（二进制格式），请转为 .docx 后再试'
          : `本工具只解 PDF / DOCX；文本文件用 file-read，图片信息用 file-info（当前：${ext || '无扩展名'}）`,
      };
    }

    // 先 stat 预检再读：解析整读进内存，不对体积设防则巨型"文档"直接撞死进程。
    const capped = await readCapped(loc.target, this.maxFileBytes, '解析');
    if (!capped.ok) {return capped;}

    try {
      const { text, meta } = ext === '.pdf'
        ? await extractPdf(capped.buffer)
        : await extractDocx(capped.buffer);
      return {
        ok: true,
        data: `[document-read] ${filename} · ${meta} · 提取 ${text.length} 字符\n---\n${truncateText(text, max_chars)}`,
      };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Parse Error: ${reason}` };
    }
  }
}

/** PDF → 逐页文本带页界标记；扫描检测在拼标记**之前**对真实页内容做——标记本身含"第/页"汉字，拼完再判永不为空。 */
async function extractPdf(buffer: Buffer): Promise<{ text: string; meta: string }> {
  const { text: pages, totalPages } = await extractText(new Uint8Array(buffer));
  const cleaned = pages.map((page) => page.trim());
  if (cleaned.every((page) => page === '')) {
    throw new Error('未提取到任何文字——很可能是扫描件（文字为图片），需要 OCR，本工具不支持');
  }
  const body = cleaned
    .map((page, i) => `—— 第 ${i + 1}/${totalPages} 页 ——\n${page}`)
    .join('\n\n');
  return { text: body, meta: `PDF ${totalPages} 页` };
}

/** DOCX → 正文文本。 */
async function extractDocx(buffer: Buffer): Promise<{ text: string; meta: string }> {
  const result = await extractRawText({ buffer });
  const text = result.value.replace(/\n{3,}/g, '\n\n').trim();
  if (text === '') {throw new Error('DOCX 内无正文文本');}
  return { text, meta: 'DOCX' };
}
