/**
 * file-write-tool.ts —— 向项目内写文本文件
 *
 * 供模型写生成产物（报告/译文，建议放 output/）或修改代码。根目录为项目根
 * （可配置）；路径仍受 path-safety 两道护栏约束，防写出项目根。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../types/index.js';
import { zodSchemaToToolParameters } from '../../utils/zod-to-schema.js';
import { projectRoot } from '../../utils/project-root.js';
import { resolveWithin, safeRelativeFilename } from './path-safety.js';

export const fileWriteToolParameters = z.object({
  filename: safeRelativeFilename('项目内的相对文件路径，如 "output/report.md" 或 "src/x.ts"'),
  content: z.string().describe('待写入文件的完整文本内容'),
});

export type FileWriteToolArgs = z.infer<typeof fileWriteToolParameters>;

export interface FileWriteToolOptions {
  readonly root?: string; // 项目根，默认 process.cwd()
}

export class FileWriteTool implements Tool {
  readonly name = 'file-write';
  readonly description =
    '将文本写入项目内文件。散文类产出（报告/译文/纪要）按布局约定写到 output/text/，代码写回源文件；'
    + '文件名须相对路径、不含 ".."。下载得到的媒体文件由 file-download/media-download 自动归位。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(fileWriteToolParameters);

  private readonly root: string;

  constructor(options: FileWriteToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = fileWriteToolParameters.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };
    }
    const { filename, content } = parsed.data;

    const target = resolveWithin(this.root, filename);
    if (target === undefined) {
      return { ok: false, error: `Invalid arguments: "${filename}" 越出了项目根目录` };
    }

    try {
      await mkdir(dirname(target), { recursive: true }); // 建父目录（幂等）
      await writeFile(target, content, 'utf8');
      return { ok: true, data: `Wrote ${content.length} characters to ${filename}` };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `File Error: ${reason}` };
    }
  }
}
