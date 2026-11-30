/**
 * search-file-tool.ts —— 按文件名搜索
 *
 * 帮助模型定位文件：递归遍历，忽略 node_modules/.git/dist 等目录，
 * 按文件名子串（忽略大小写）匹配，返回相对项目根的路径。
 */
import { readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../types/index.js';
import { zodSchemaToToolParameters } from '../../utils/zod-to-schema.js';
import { projectRoot } from '../../utils/project-root.js';
import { resolveWithin } from './path-safety.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.cache', 'out']);

export const searchFileParameters = z.object({
  query: z.string().min(1).describe('文件名包含的字符串，忽略大小写'),
  path: z.string().optional().describe('搜索根目录（相对项目根），缺省项目根'),
  maxResults: z.number().int().min(1).max(100).default(20).optional().describe('最多返回条数，默认 20'),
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
    const parsed = searchFileParameters.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };
    }
    const { query, path, maxResults = 20 } = parsed.data;
    // 第二道护栏：搜索起点必须落在项目根内。
    const start = path === undefined || path === ''
      ? this.root
      : resolveWithin(this.root, path);
    if (start === undefined) {
      return { ok: false, error: `Invalid arguments: "${path}" 越出了项目根目录` };
    }

    try {
      const matches: string[] = [];
      await this.search(start, query.toLowerCase(), maxResults, matches);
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
