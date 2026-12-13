/**
 * document-read-tool.ts —— 二进制文档转正文
 *
 * 把"放进来的文件"变成模型能读的文本，回答文件内容问题就走这条路。与 file-read
 * 的分工按文件形态：文本源文件读那边；PDF 与 Word 的文字藏在二进制容器里，直接
 * 读回来的是乱码字节，得先解析，归这里。
 *
 * PDF 逐页提取并带页界标记，模型回答时能指出内容在第几页；标记用全局页号，按页
 * 取窗口后页码仍与实际文档对得上。Word 只抽正文文本。解析要把整份文档读进内存，
 * 所以读之前先过体积闸门。
 *
 * 已知边界：扫描件的"文字"是图片，从文档结构里提不出文本，如实返回提示；
 * 老式 .doc 不支持，需要先转成 docx。
 */
import { stat } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { z } from 'zod';
import { extractText } from 'unpdf';
import { extractRawText } from 'mammoth';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { formatBytes } from '../../../utils/format.js';
import { truncateText } from '../../../utils/truncate.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { safeRelativeFilename, withinRoot } from '../support/path-safety.js';
import { readCapped } from '../support/read-cap.js';
import { secretReadNote } from '../support/secret-path.js';
import { parseToolArgs } from '../support/tool-args.js';

export const documentReadParameters = z.object({
  filename: safeRelativeFilename('项目内文档的相对路径，如 "output/docs/report.pdf"'),
  page_from: z.number().int().min(1).optional()
    .describe('起始页（1 起，仅 PDF）：长文档按页定位，避免一次塞爆窗口'),
  page_to: z.number().int().min(1).optional()
    .describe('结束页（含，仅 PDF）；缺省=page_from，两者都缺省=全页'),
  offset: z.number().int().min(0).default(0).optional()
    .describe('从提取正文第 N 字符开始返回（翻页用；未分页的长文尤其有用）'),
  max_chars: z.number().int().min(0).max(300_000).default(80_000).optional()
    .describe('返回正文最大字符数，默认 80000；超长请分页/分段处理'),
});

export type DocumentReadToolArgs = z.infer<typeof documentReadParameters>;

/** 整本解析（不带页码范围）的缺省体积门槛（兆）：同步 CPU 活，超线即在限时环境里打断不了。 */
const DEFAULT_FULL_PARSE_MB = 8;

export interface DocumentReadToolOptions {
  readonly root?: string;
  readonly maxFileMb?: number;      // 预检上限：解析需整读进内存，不设防则巨型"文档"直接撞死进程，默认 50
  readonly fullParseMb?: number;    // 未指定页码范围时的整本解析上限，默认 8；设 0 等于关掉这道门槛
}

export class DocumentReadTool implements Tool {
  readonly name = 'document-read';
  // 纯只读：同轮相邻调用可并行执行（AgentLoop 按本声明分组，结果按调用序写回）。
  readonly concurrency = 'parallel' as const;
  readonly description =
    '提取 PDF / DOCX 的正文文本（PDF 保留页界标记），供回答文档内容的问题。'
    + '长文档用 page_from/page_to（PDF）或 offset/max_chars 分段读，别一次全拿。'
    + '扫描件与老式 .doc 不支持；纯文本文件请直接用 file-read。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(documentReadParameters);

  private readonly root: string;
  private readonly maxFileBytes: number;
  private readonly fullParseBytes: number;

  constructor(options: DocumentReadToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
    this.maxFileBytes = (options.maxFileMb ?? 50) * 1024 * 1024;
    this.fullParseBytes = (options.fullParseMb ?? DEFAULT_FULL_PARSE_MB) * 1024 * 1024;
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(documentReadParameters, args);
    if (!parsed.ok) {return parsed;}
    const { filename, max_chars = 80_000, page_from, page_to, offset = 0 } = parsed.data;

    const loc = withinRoot(this.root, filename);
    if (!loc.ok) {return loc;}
    // 文档工具同样拉黑凭据名（config.json 改叫别的后缀也过不了扩展名关，这里防的是同名伪装）。
    const secret = secretReadNote(filename);
    if (secret !== undefined) {return { ok: false, error: secret };}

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
    //
    // 再加一道**解析前**的门槛：PDF 抽取是同步 CPU 活（JS 单线程里谁也打断不了它），运行级
    // 取消与挂钟截止都要等事件循环空出来才生效。所以只能在这里拦——超过门槛且模型没指定
    // 页码范围（即"整本都要"）时拒绝一次，并把分页出路讲清楚：让模型改成分段读，而不是
    // 让它把限时环境耗死在一个人质式的解析调用上。
    const info = await stat(loc.target).catch(() => undefined);
    if (info !== undefined && ext === '.pdf' && page_from === undefined && page_to === undefined
      && this.fullParseBytes > 0 && info.size > this.fullParseBytes) {
      return {
        ok: false,
        error: `File Error: ${formatBytes(info.size)} 的 PDF 未指定页码范围，拒绝整本解析（同步解析不可中断）。`
          + '先用 file-info 看页数，再带 page_from/page_to 分段读',
      };
    }
    const capped = await readCapped(loc.target, this.maxFileBytes, '解析');
    if (!capped.ok) {return capped;}

    try {
      let text: string;
      let meta: string;
      if (ext === '.pdf') {
        const pages = await extractPdfPages(capped.buffer);
        const from = page_from ?? 1;
        const to = Math.min(page_to ?? page_from ?? pages.totalPages, pages.totalPages);
        if ((page_from !== undefined || page_to !== undefined) && (from > pages.totalPages || from > to)) {
          return { ok: false, error: `Invalid arguments: 页码 ${from}-${page_to ?? from} 超出范围（共 ${pages.totalPages} 页）` };
        }
        // 页界标记用全局页号：模型引页码时与实际文档一致。
        text = pages.texts.slice(from - 1, to)
          .map((page, i) => `—— 第 ${from + i}/${pages.totalPages} 页 ——\n${page}`)
          .join('\n\n');
        meta = from === 1 && to === pages.totalPages
          ? `PDF ${pages.totalPages} 页`
          : `PDF 共 ${pages.totalPages} 页 · 返回第 ${from}-${to} 页`;
      } else {
        if (page_from !== undefined || page_to !== undefined) {
          return { ok: false, error: 'Invalid arguments: 分页仅支持 PDF；DOCX 请用 offset/max_chars 分段' };
        }
        const docx = await extractDocx(capped.buffer);
        text = docx.text;
        meta = docx.meta;
      }
      const windowed = offset > 0 ? text.slice(offset) : text;
      return {
        ok: true,
        data: `[document-read] ${filename} · ${meta} · 正文 ${text.length} 字符${offset > 0 ? ` · 自偏移 ${offset}` : ''}\n---\n${truncateText(windowed, max_chars)}`,
      };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Parse Error: ${reason}` };
    }
  }
}

/**
 * PDF → 逐页文本数组（未拼页界标记）；扫描检测在拼标记**之前**对真实页内容做——
 * 标记本身含"第/页"汉字，拼完再判永不为空（A1 回归）。选页在调用层，此处只交原料。
 */
async function extractPdfPages(buffer: Buffer): Promise<{ texts: string[]; totalPages: number }> {
  const { text: pages, totalPages } = await extractText(new Uint8Array(buffer));
  const cleaned = pages.map((page) => page.trim());
  if (cleaned.every((page) => page === '')) {
    throw new Error('未提取到任何文字——很可能是扫描件（文字为图片），需要 OCR，本工具不支持');
  }
  return { texts: cleaned, totalPages };
}

/** DOCX → 正文文本。 */
async function extractDocx(buffer: Buffer): Promise<{ text: string; meta: string }> {
  const result = await extractRawText({ buffer });
  const text = result.value.replace(/\n{3,}/g, '\n\n').trim();
  if (text === '') {throw new Error('DOCX 内无正文文本');}
  return { text, meta: 'DOCX' };
}
