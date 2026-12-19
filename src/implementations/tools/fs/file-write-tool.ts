/**
 * file-write-tool.ts —— 向项目内写文本文件
 *
 * 供模型产出报告、译文之类的文件，或修改代码；产物建议放输出目录。路径走与其他
 * 文件工具相同的闸门，限在项目根内。每次成功在产物账本记一行：生成的与下载的产物
 * 进同一本账，盘点时不漏项。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { appendManifest } from '../support/manifest.js';
import { classifyKind } from '../support/output-layout.js';
import { safeRelativeFilename, withinRoot } from '../support/path-safety.js';
import { secretWriteNote } from '../support/secret-path.js';
import { parseToolArgs } from '../support/tool-args.js';

export const fileWriteParameters = z.object({
  filename: safeRelativeFilename('项目内的相对文件路径，如 "output/report.md" 或 "src/x.ts"'),
  content: z.string().describe('待写入文件的完整文本内容'),
});

export type FileWriteToolArgs = z.infer<typeof fileWriteParameters>;

export interface FileWriteToolOptions {
  readonly root?: string; // 项目根，缺省取 projectRoot()（不是 cwd：装配层靠注入 root 隔离每题/每测的落点）
}

export class FileWriteTool implements Tool {
  readonly name = 'file-write';
  readonly description =
    '将文本写入项目内文件。散文类产出（报告/译文/纪要）按布局约定写到 output/text/，代码写回源文件；'
    + '文件名须相对路径、不含 ".."。下载得到的媒体文件由 file-download/media-download 自动归位。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(fileWriteParameters);

  private readonly root: string;

  constructor(options: FileWriteToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(fileWriteParameters, args);
    if (!parsed.ok) {return parsed;}
    const { filename, content } = parsed.data;

    // 写入侧同守凭据名单：只拦读等于留了反向口子——能写就能覆盖 config.json / .env。
    const secret = secretWriteNote(filename);
    if (secret !== undefined) {return { ok: false, error: secret };}

    const loc = withinRoot(this.root, filename);
    if (!loc.ok) {return loc;}
    const target = loc.target;

    try {
      await mkdir(dirname(target), { recursive: true }); // 建父目录（幂等）
      await writeFile(target, content, 'utf8');
      // 记账：url 用 write:// 占位（非下载来源）；去重查询只认 http URL，不互扰。
      await appendManifest(this.root, {
        at: new Date().toISOString(),
        via: 'file-write',
        url: `write://${filename}`,
        path: filename,
        bytes: Buffer.byteLength(content, 'utf8'),
        kind: classifyKind(basename(filename)),
        session: context.sessionId,
      });
      return { ok: true, data: `Wrote ${content.length} characters to ${filename}` };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `File Error: ${reason}` };
    }
  }
}
