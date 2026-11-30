/**
 * file-read-tool.ts —— 读项目内的文本文件
 *
 * 供模型读取代码、配置、资料等。根目录为项目根（可配置）；路径仍受
 * path-safety 两道护栏约束（相对名 + 目录内），防写出项目根。
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../types/index.js';
import { zodSchemaToToolParameters } from '../../utils/zod-to-schema.js';
import { projectRoot } from '../../utils/project-root.js';
import { resolveWithin, safeRelativeFilename } from './path-safety.js';

const TEXT_ENCODINGS = ['utf-8', 'utf8', 'ascii', 'latin1', 'base64'] as const;

export const fileReadToolParameters = z.object({
  filename: safeRelativeFilename('项目内文件的相对路径，如 "src/main.ts"'),
  max_chars: z.number().int().min(0).default(100_000).optional(),
  encoding: z.enum(TEXT_ENCODINGS).default('utf-8'),
});

export type FileReadToolArgs = z.infer<typeof fileReadToolParameters>;

export interface FileReadToolOptions {
  readonly root?: string; // 项目根，默认 process.cwd()
}

export class FileReadTool implements Tool {
  readonly name = 'file-read';
  readonly description = '读取项目内的文本文件内容（代码、配置、资料等）。按相对路径读取。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(fileReadToolParameters);

  private readonly root: string;

  constructor(options: FileReadToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = fileReadToolParameters.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };
    }
    const { filename, max_chars = 100_000, encoding } = parsed.data;

    const target = resolveWithin(this.root, filename);
    if (target === undefined) {
      return { ok: false, error: `Invalid arguments: "${filename}" 越出了项目根目录` };
    }

    try {
      const raw = await readFile(target, encoding);
      const content = raw.length > max_chars && max_chars > 0
        ? raw.slice(0, max_chars) + `\n[已截断，超出 ${raw.length - max_chars} 字符]`
        : raw;
      return { ok: true, data: content };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `File Error: ${reason}` };
    }
  }
}
