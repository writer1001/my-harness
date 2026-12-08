/**
 * list-dir-tool.ts —— 列目录
 *
 * 帮模型摸清项目结构：默认列项目根，可指定子目录，输出区分目录与文件。目录参数
 * 允许指向根本身，落点仍过闸门。
 */
import { readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { withinRootDir } from '../support/path-safety.js';
import { parseToolArgs } from '../support/tool-args.js';
import { truncateText } from '../../../utils/truncate.js';

/** 目录清单回喂上限（字符）：七个文件工具里唯一不设防的就是这里，补上统一口径。 */
const LIST_CAP = 20_000;

export const listDirParameters = z.object({
  path: z.string().optional().describe('要列的目录（相对项目根，"." 或省略 = 项目根）'),
});

export type ListDirToolArgs = z.infer<typeof listDirParameters>;

export interface ListDirToolOptions {
  readonly root?: string;
}

export class ListDirTool implements Tool {
  readonly name = 'list-dir';
  readonly description = '列出目录内容，区分子目录与文件。用于了解项目结构、定位文件。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(listDirParameters);

  private readonly root: string;

  constructor(options: ListDirToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(listDirParameters, args);
    if (!parsed.ok) {return parsed;}
    // 第二道护栏：目录路径必须落在项目根内；"." 是根目录的合法写法（与文件工具不同）。
    const loc = withinRootDir(this.root, parsed.data.path);
    if (!loc.ok) {return loc;}
    const target = loc.target;

    try {
      const names = (await readdir(target)).sort();
      const rows = await Promise.all(names.map(async (name) => {
        const entry = resolve(target, name);
        const info = await stat(entry);
        return `${info.isDirectory() ? '[dir] ' : '[file]'} ${name}`;
      }));
      // 与其他回喂口径一致过截断闸门：node_modules 这类巨型目录整单拼回会把窗口撑穿。
      const data = rows.length > 0 ? rows.join('\n') : '（空目录）';
      return { ok: true, data: truncateText(data, LIST_CAP) };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `File Error: ${reason}` };
    }
  }
}
