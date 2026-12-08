/**
 * search-file-tool.ts —— 按文件名搜索
 *
 * 帮模型定位文件：从项目根内递归遍历，文件名做不区分大小写的子串匹配，返回相对
 * 根的路径。依赖与构建产物一类的目录直接跳过——那不是要找的东西，扫了纯属浪费。
 */
import { readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { withinRootDir } from '../support/path-safety.js';
import { parseToolArgs } from '../support/tool-args.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.cache', 'out']);

export const searchFileParameters = z.object({
  query: z.string().min(1).describe('文件名包含的字符串，忽略大小写'),
  path: z.string().optional().describe('搜索根目录（相对项目根，"." 或省略 = 项目根）'),
  max_results: z.number().int().min(1).max(100).default(20).optional().describe('最多返回条数，默认 20'),
});

export type SearchFileArgs = z.infer<typeof searchFileParameters>;

export interface SearchFileOptions {
  readonly root?: string;
}

export class SearchFileTool implements Tool {
  readonly name = 'search-file';
  readonly description =
    '按文件名搜索文件（忽略大小写，跳过 node_modules/.git/dist 等目录），返回相对项目根的路径。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(searchFileParameters);

  private readonly root: string;

  constructor(options: SearchFileOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(searchFileParameters, args);
    if (!parsed.ok) {return parsed;}
    const { query, path, max_results: maxResults = 20 } = parsed.data;
    // 第二道护栏：搜索起点必须在项目根内；目录参数允许 "."。
    const loc = withinRootDir(this.root, path);
    if (!loc.ok) {return loc;}

    try {
      const matches: string[] = [];
      await this.search(loc.target, query.toLowerCase(), maxResults, matches);
      return { ok: true, data: matches.length > 0 ? matches.join('\n') : '（无匹配）' };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `File Error: ${reason}` };
    }
  }

  private async search(dir: string, query: string, maxResults: number, out: string[]): Promise<void> {
    if (out.length >= maxResults) {
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxResults) {
        return;
      }
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        await this.search(join(dir, entry.name), query, maxResults, out);
      } else if (entry.name.toLowerCase().includes(query)) {
        out.push(relative(this.root, join(dir, entry.name)));
      }
    }
  }
}
