/**
 * search-file-tool.ts —— 按文件名搜索
 *
 * 帮模型定位文件：从项目根内递归遍历，文件名做不区分大小写的子串匹配，返回相对
 * 根的路径。依赖与构建产物一类的目录直接跳过——那不是要找的东西，扫了纯属浪费。
 *
 * 三道自保护与 search-content 同规格，缺一不可：遍历条目上限
 * （命中数限制管不住"一个都没命中"的情形，那正是遍历最贵的形状）、工具级挂钟（否则
 * 退回全局十分钟兜底）、以及每层核对取消信号——遍历不读文件所以便宜，但目录树深到
 * 十万级时它照样是同步 IO 密集活，Ctrl+C 与预算到点必须能停下它。
 */
import { readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { withinRootDir } from '../support/path-safety.js';
import { shouldSkipDir } from '../support/scan-ignore.js';
import { aborted } from '../../../utils/abort.js';
import { parseToolArgs } from '../support/tool-args.js';

/** 遍历条目上限：与命中数无关的自保护——搜不到东西时遍历最贵。 */
const MAX_SCANNED_ENTRIES = 20_000;

export const searchFileParameters = z.object({
  query: z.string().min(1).describe('文件名包含的字符串，忽略大小写'),
  path: z.string().optional().describe('搜索根目录（相对项目根，"." 或省略 = 项目根）'),
  max_results: z.number().int().min(1).max(100).default(20).optional().describe('最多返回条数，默认 20'),
});

export type SearchFileArgs = z.infer<typeof searchFileParameters>;

export interface SearchFileOptions {
  readonly root?: string;
  /** 遍历条目上限覆盖（测试用小值钉住自保护；缺省 MAX_SCANNED_ENTRIES）。 */
  readonly scanEntryCap?: number;
}

/** 一次递归遍历的可变进度：命中、已扫条目、是否触顶、是否被取消。 */
interface SearchWalk {
  hits: string[];
  scanned: number;
  stoppedByCap: boolean;
  cancelled: boolean;
}

export class SearchFileTool implements Tool {
  readonly name = 'search-file';
  // 纯只读：同轮相邻调用可并行执行（AgentLoop 按本声明分组，结果按调用序写回）。
  readonly concurrency = 'parallel' as const;
  readonly description =
    '按文件名搜索文件（忽略大小写，跳过 node_modules/.git/dist 等目录），返回相对项目根的路径。'
    + '命中数与遍历量都有上限，没找到就换更独特的片段或指定 path 缩小范围。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(searchFileParameters);
  /** 全仓遍历的窗口：与 search-content 同档，别让一次找文件吃掉整轮预算。 */
  readonly timeoutMs = 120_000;

  private readonly root: string;
  private readonly entryCap: number;

  constructor(options: SearchFileOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
    this.entryCap = options.scanEntryCap ?? MAX_SCANNED_ENTRIES;
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(searchFileParameters, args);
    if (!parsed.ok) {return parsed;}
    const { query, path, max_results: maxResults = 20 } = parsed.data;
    // 第二道护栏：搜索起点必须在项目根内；目录参数允许 "."。
    const loc = withinRootDir(this.root, path);
    if (!loc.ok) {return loc;}

    const walk = { hits: [] as string[], scanned: 0, stoppedByCap: false, cancelled: false };
    try {
      await this.search(loc.target, query.toLowerCase(), maxResults, walk, context.signal);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `File Error: ${reason}` };
    }
    // 取消要如实说：静默交出一份不完整清单，模型会当成"仓库里就这些"。
    if (walk.cancelled) {return { ok: false, error: '文件名搜索已取消（用户中断或本轮预算到点），未返回不完整清单' };}
    if (walk.hits.length === 0) {
      return { ok: true, data: walk.stoppedByCap
        ? `（无匹配。已扫满 ${this.entryCap} 个目录条目仍未命中：换更独特的片段，或用 path 指定子目录）`
        : '（无匹配）' };
    }
    const note = walk.stoppedByCap ? `\n\n（已达遍历上限 ${this.entryCap} 条目，仓库后段未扫）`
      : walk.hits.length >= maxResults ? `\n\n（已达 ${maxResults} 条命中上限，可能还有其它匹配）` : '';
    return { ok: true, data: `${walk.hits.join('\n')}${note}` };
  }

  private async search(
    dir: string, query: string, maxResults: number,
    walk: SearchWalk,
    signal?: AbortSignal,
  ): Promise<void> {
    // 每层入口先问取消：遍历是 await 链，只要肯看信号就能在下一个目录处停下。
    if (aborted(signal)) {walk.cancelled = true; return;}
    if (walk.hits.length >= maxResults || walk.scanned >= this.entryCap) {
      if (walk.scanned >= this.entryCap) {walk.stoppedByCap = true;}
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;   // 无权限或已消失：跳过这一支，不让整次搜索失败
    }
    for (const entry of entries) {
      if (aborted(signal)) {walk.cancelled = true; return;}
      if (walk.hits.length >= maxResults) {return;}
      if (walk.scanned >= this.entryCap) {walk.stoppedByCap = true; return;}
      walk.scanned += 1;
      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) {
          continue;
        }
        await this.search(join(dir, entry.name), query, maxResults, walk, signal);
      } else if (entry.name.toLowerCase().includes(query)) {
        walk.hits.push(relative(this.root, join(dir, entry.name)));
      }
    }
  }
}
