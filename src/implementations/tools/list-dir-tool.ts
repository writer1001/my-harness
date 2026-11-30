/**
 * list-dir-tool.ts —— 列目录
 *
 * 帮助模型了解项目结构：默认列项目根，可指定子目录；区分子目录与文件。
 */
import { readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../types/index.js';
import { zodSchemaToToolParameters } from '../../utils/zod-to-schema.js';
import { projectRoot } from '../../utils/project-root.js';
import { resolveWithin } from './path-safety.js';

export const listDirToolParameters = z.object({
  path: z.string().optional().describe('要列的目录（相对项目根），缺省为项目根'),
});

export type ListDirToolArgs = z.infer<typeof listDirToolParameters>;

export interface ListDirToolOptions {
  readonly root?: string;
}

export class ListDirTool implements Tool {
  readonly name = 'list-dir';
  readonly description = '列出目录内容，区分子目录与文件。用于了解项目结构、定位文件。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(listDirToolParameters);

  private readonly root: string;

  constructor(options: ListDirToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = listDirToolParameters.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };
    }
    // 第二道护栏：目录路径必须落在项目根内（与 file 工具同一条规则）。
    const target = parsed.data.path === undefined || parsed.data.path === ''
      ? this.root
      : resolveWithin(this.root, parsed.data.path);
    if (target === undefined) {
      return { ok: false, error: `Invalid arguments: "${parsed.data.path}" 越出了项目根目录` };
    }

    try {
      const names = (await readdir(target)).sort();
      const rows = await Promise.all(names.map(async (name) => {
        const entry = resolve(target, name);
        const info = await stat(entry);
        return `${info.isDirectory() ? '[dir] ' : '[file]'} ${name}`;
      }));
      return { ok: true, data: rows.length > 0 ? rows.join('\n') : '（空目录）' };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `File Error: ${reason}` };
    }
  }
}
