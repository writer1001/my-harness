/**
 * input-read-tool.ts —— 读 input/ 目录里的文本文件（用户导入素材）
 *
 * input/ 是用户导入素材的只读目录。安全策略共用 path-safety。
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../types/index.js';
import { zodSchemaToToolParameters } from '../../utils/zod-to-schema.js';
import { projectRoot } from '../../utils/project-root.js';
import { resolveWithin, safeRelativeFilename } from './path-safety.js';

const TEXT_ENCODINGS = ['utf-8', 'utf8', 'ascii', 'latin1', 'base64'] as const;

export const inputReadToolParameters = z.object({
  filename: safeRelativeFilename('相对于 input/ 目录的文件路径，如 "素材.txt"'),
  max_chars: z.number().int().min(0).default(100_000).optional(),
  encoding: z.enum(TEXT_ENCODINGS).default('utf-8'),
});

export type InputReadToolArgs = z.infer<typeof inputReadToolParameters>;

export interface InputReadToolOptions {
  readonly inputDir?: string;
}

export class InputReadTool implements Tool {
  readonly name = 'input-read';
  readonly description =
    '读取 input/ 目录下的文本文件内容（用户导入的素材）。用于查看用户预先放入的参考资料。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(inputReadToolParameters);

  private readonly inputDir: string;

  constructor(options: InputReadToolOptions = {}) {
    // input/ 相对项目根，而非 cwd。
    this.inputDir = resolve(options.inputDir ?? join(projectRoot(), 'input'));
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = inputReadToolParameters.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };
    }
    const { filename, max_chars = 100_000, encoding } = parsed.data;

    const target = resolveWithin(this.inputDir, filename);
    if (target === undefined) {
      return { ok: false, error: `Invalid arguments: "${filename}" escapes the input directory` };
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
