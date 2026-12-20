/**
 * file-read-tool.ts —— 读项目内的文本文件
 *
 * 供模型读代码、配置与资料。根目录是项目根，装配时可注入。路径走共用的文件闸门：
 * 先拒绝绝对路径、盘符与上级目录段，解析之后还要核对落点确实在根内。体积预检与
 * 截断口径和 document-read、input-read 共用同一套。
 */
import { resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { truncateText } from '../../../utils/truncate.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { safeRelativeFilename, withinRoot } from '../support/path-safety.js';
import { maxFileBytesFromMb, readCapped } from '../support/read-cap.js';
import { secretReadNote } from '../support/secret-path.js';
import { parseToolArgs } from '../support/tool-args.js';

const TEXT_ENCODINGS = ['utf-8', 'utf8', 'ascii', 'latin1', 'base64'] as const;

export const fileReadParameters = z.object({
  filename: safeRelativeFilename('项目内文件的相对路径，如 "src/main.ts"'),
  max_chars: z.number().int().min(0).default(100_000).optional(),
  encoding: z.enum(TEXT_ENCODINGS).default('utf-8'),
});

export type FileReadToolArgs = z.infer<typeof fileReadParameters>;

export interface FileReadToolOptions {
  readonly root?: string; // 项目根，缺省取 projectRoot()（不是 cwd：装配层靠注入 root 隔离每题/每测的落点）
  readonly maxFileMb?: number; // 读入预检上限（返回虽被 max_chars 截断，readFile 仍是全量进内存）；缺省用 read-cap 的 DEFAULT_MAX_FILE_MB
}

export class FileReadTool implements Tool {
  readonly name = 'file-read';
  // 纯只读：同轮相邻调用可并行执行（AgentLoop 按本声明分组，结果按调用序写回）。
  readonly concurrency = 'parallel' as const;
  readonly description = '读取项目内的文本文件内容（代码、配置、资料等）。按相对路径读取。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(fileReadParameters);

  private readonly root: string;
  private readonly maxFileBytes: number;

  constructor(options: FileReadToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
    this.maxFileBytes = maxFileBytesFromMb(options.maxFileMb);
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(fileReadParameters, args);
    if (!parsed.ok) {return parsed;}
    const { filename, max_chars = 100_000, encoding } = parsed.data;

    const loc = withinRoot(this.root, filename);
    if (!loc.ok) {return loc;}
    const secret = secretReadNote(filename);
    if (secret !== undefined) {return { ok: false, error: secret };}

    // 先 stat 预检体积再读：截断保护的是返回量，不是内存峰值。
    const capped = await readCapped(loc.target, this.maxFileBytes, '读取');
    if (!capped.ok) {return capped;}
    return { ok: true, data: truncateText(capped.buffer.toString(encoding), max_chars) };
  }
}
