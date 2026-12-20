/**
 * input-read-tool.ts —— 读用户导入的素材
 *
 * input 目录是用户自己放文件的地方，工具对它只读，路径限制在这个目录之内。体积
 * 预检与截断口径同其他读取工具。
 */
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { truncateText } from '../../../utils/truncate.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { resolveWithin, safeRelativeFilename } from '../support/path-safety.js';
import { maxFileBytesFromMb, readCapped } from '../support/read-cap.js';
import { secretReadNote } from '../support/secret-path.js';
import { parseToolArgs } from '../support/tool-args.js';

const TEXT_ENCODINGS = ['utf-8', 'utf8', 'ascii', 'latin1', 'base64'] as const;

export const inputReadParameters = z.object({
  filename: safeRelativeFilename('相对于 input/ 目录的文件路径，如 "素材.txt"'),
  max_chars: z.number().int().min(0).default(100_000).optional(),
  encoding: z.enum(TEXT_ENCODINGS).default('utf-8'),
});

export type InputReadToolArgs = z.infer<typeof inputReadParameters>;

export interface InputReadToolOptions {
  readonly inputDir?: string;
  readonly maxFileMb?: number; // 读入预检上限（与 file-read 同口径）；缺省用 read-cap 的 DEFAULT_MAX_FILE_MB
}

export class InputReadTool implements Tool {
  readonly name = 'input-read';
  // 纯只读：同轮相邻调用可并行执行（AgentLoop 按本声明分组，结果按调用序写回）。
  readonly concurrency = 'parallel' as const;
  readonly description =
    '读取 input/ 目录下的文本文件内容（用户导入的素材）。用于查看用户预先放入的参考资料。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(inputReadParameters);

  private readonly inputDir: string;
  private readonly maxFileBytes: number;

  constructor(options: InputReadToolOptions = {}) {
    // input/ 相对项目根，而非 cwd。
    this.inputDir = resolve(options.inputDir ?? join(projectRoot(), 'input'));
    this.maxFileBytes = maxFileBytesFromMb(options.maxFileMb);
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(inputReadParameters, args);
    if (!parsed.ok) {return parsed;}
    const { filename, max_chars = 100_000, encoding } = parsed.data;

    const target = resolveWithin(this.inputDir, filename);
    if (target === undefined) {
      return { ok: false, error: `Invalid arguments: "${filename}" escapes the input directory` };
    }
    // 素材目录里也可能混进登录态（cookies.txt）：同样拉黑。
    const secret = secretReadNote(filename);
    if (secret !== undefined) {return { ok: false, error: secret };}

    const capped = await readCapped(target, this.maxFileBytes, '读取');
    if (!capped.ok) {return capped;}
    return { ok: true, data: truncateText(capped.buffer.toString(encoding), max_chars) };
  }
}
