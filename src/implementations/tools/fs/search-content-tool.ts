/**
 * search-content-tool.ts —— 按文件内容搜索
 *
 * 与 search-file 的分工：那边按文件名找"文件在哪"，这里按内容找"哪句话在哪个文件的哪一行"。
 * 典型场景是"哪个文件提到过这个函数/这个说法"，只靠文件名找不到。
 *
 * 三条必须做对的事：
 * - **跳过凭据文件**：扫全仓并把命中行回喂，等于给模型一条绕过读侧拉黑的通道——
 *   搜 "apiKey" 就会把密钥原文连同行号一起带进窗口，随后发给服务商并永久落 trace。
 *   所以凭据名单在这里是排除条件，不是可选项。
 * - 逐文件体积设限：一个巨型 JSON 数据文件不该把整份读进内存。
 * - 命中即停：找到一个匹配就不再读该文件其余部分，也到了总数上限就整体收手，
 *   否则一次搜索能扫完整棵依赖树。
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { truncateText } from '../../../utils/truncate.js';
import { withinRootDir } from '../support/path-safety.js';
import { isSecretPath } from '../support/secret-path.js';
import { isLikelyBinary, shouldSkipDir } from '../support/scan-ignore.js';
import { aborted } from '../../../utils/abort.js';
import { parseToolArgs } from '../support/tool-args.js';

/** 单文件读取上限：超过就当它是数据文件跳过，不参与内容搜索。 */
const MAX_SCANNED_BYTES = 1024 * 1024;
/** 命中行的展示长度：整行可能是压缩后的一行 JS，不设限会把窗口撑穿。 */
const MAX_LINE_CHARS = 240;
/** 最多扫描多少个文件：目录遍历的自保护，与命中数无关。 */
const MAX_SCANNED_FILES = 4000;

export const searchContentParameters = z.object({
  query: z.string().min(2).describe('要找的文本片段（子串匹配），至少 2 个字符'),
  path: z.string().optional().describe('搜索根目录（相对项目根，"." 或省略 = 项目根）'),
  case_sensitive: z.boolean().default(false).optional().describe('区分大小写，默认不区分'),
  glob: z.string().min(1).optional()
    .describe('文件名包含此串才算（如 ".ts"、"README"），用于缩小范围'),
  max_results: z.number().int().min(1).max(200).default(40).optional()
    .describe('最多返回多少条命中（默认 40，上限 200）'),
});

export type SearchContentArgs = z.infer<typeof searchContentParameters>;

export interface SearchContentToolOptions {
  readonly root?: string;
}

interface ScanState {
  readonly matches: string[];
  scanned: number;
  skippedLarge: number;
  skippedSecret: number;
  stopped: boolean;
  cancelled: boolean;
}

export class SearchContentTool implements Tool {
  readonly name = 'search-content';
  // 纯只读：同轮相邻调用可并行执行（AgentLoop 按本声明分组，结果按调用序写回）。
  readonly concurrency = 'parallel' as const;
  readonly description =
    '按内容搜索项目内的文本文件，返回 "路径:行号: 命中行" 列表。问"哪段代码/哪个文件提到过 X"用它；'
    + '按文件名找用 search-file。自动跳过依赖与构建目录、二进制、超大文件与含凭据的文件'
    + '（config.json、.env、cookies 等一律不扫，命中会回喂密钥原文）。命中数有上限，找不到就加 glob 缩小范围。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(searchContentParameters);
  /** 全仓扫描是同步 IO 密集操作：给足但有限的窗口，别让它把整轮拖住。 */
  readonly timeoutMs = 120_000;

  private readonly root: string;

  constructor(options: SearchContentToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(searchContentParameters, args);
    if (!parsed.ok) {return parsed;}
    const { query, path, case_sensitive: caseSensitive = false, glob, max_results: maxResults = 40 } = parsed.data;

    const loc = withinRootDir(this.root, path);
    if (!loc.ok) {return loc;}

    const needle = caseSensitive ? query : query.toLowerCase();
    const state: ScanState = { matches: [], scanned: 0, skippedLarge: 0, skippedSecret: 0, stopped: false, cancelled: false };

    try {
      await this.walk(loc.target, needle, caseSensitive, glob, maxResults, state, context.signal);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `File Error: ${reason}` };
    }
    // 取消优先于任何结果：交出一份被截断的命中清单，模型会把它当成完整答案。
    if (state.cancelled) {return { ok: false, error: '内容搜索已取消（用户中断或本轮预算到点），未返回不完整结果' };}

    return { ok: true, data: this.render(state, maxResults, query, glob) };
  }

  private async walk(
    dir: string, needle: string, caseSensitive: boolean,
    glob: string | undefined, maxResults: number, state: ScanState, signal?: AbortSignal,
  ): Promise<void> {
    // 每层核对取消：整仓扫描是这条工具链上最贵的同步 IO，取消后不该继续读下去。
    if (aborted(signal)) {state.cancelled = true; return;}
    if (state.matches.length >= maxResults || state.scanned >= MAX_SCANNED_FILES) {
      state.stopped = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {return;}   // 无权限或已消失的目录：跳过而不是让整次搜索失败

    for (const entry of entries) {
      if (aborted(signal)) {state.cancelled = true; return;}
      if (state.matches.length >= maxResults || state.scanned >= MAX_SCANNED_FILES) {state.stopped = true; return;}
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) {continue;}
        await this.walk(full, needle, caseSensitive, glob, maxResults, state, signal);
        continue;
      }
      if (!entry.isFile() || isLikelyBinary(entry.name)) {continue;}
      if (glob !== undefined && !entry.name.toLowerCase().includes(glob.toLowerCase())) {continue;}
      // 相对根的路径来判断凭据名单：名单是按项目根写的相对形态。
      if (isSecretPath(relative(this.root, full))) {state.skippedSecret += 1; continue;}
      await this.scanFile(full, needle, caseSensitive, maxResults, state);
    }
  }

  private async scanFile(
    full: string, needle: string, caseSensitive: boolean, maxResults: number, state: ScanState,
  ): Promise<void> {
    const info = await stat(full).catch(() => undefined);
    if (info === undefined || !info.isFile()) {return;}
    if (info.size > MAX_SCANNED_BYTES) {state.skippedLarge += 1; return;}

    state.scanned += 1;
    let content: string;
    try {
      content = await readFile(full, 'utf8');
    } catch {return;}   // 二进制误判或读权限问题：少搜一个文件，不该中断整次搜索
    if (content.includes('\u0000')) {return;}   // 含 NUL 视为二进制，即使扩展名骗过了判定

    const rel = relative(this.root, full);
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      const hay = caseSensitive ? line : line.toLowerCase();
      if (!hay.includes(needle)) {continue;}
      state.matches.push(`${rel}:${i + 1}: ${truncateText(line.trim(), MAX_LINE_CHARS)}`);
      // 一个文件可能上千行都命中（例如日志），全列出来对模型没有额外价值且挤掉其他文件。
      if (state.matches.length >= maxResults) {state.stopped = true; return;}
    }
  }

  private render(state: ScanState, maxResults: number, query: string, glob: string | undefined): string {
    const notes: string[] = [];
    if (state.stopped && state.matches.length >= maxResults) {notes.push(`已达 ${maxResults} 条上限，可能还有未列出的命中`);}
    if (state.skippedLarge > 0) {notes.push(`跳过 ${state.skippedLarge} 个超大文件`);}
    if (state.skippedSecret > 0) {notes.push(`跳过 ${state.skippedSecret} 个含凭据的文件（不扫，防密钥进窗口）`);}
    const scope = `已扫 ${state.scanned} 个文件${glob === undefined ? '' : `（文件名含 "${glob}"）`}`;

    if (state.matches.length === 0) {
      return `search-content "${query}"：无命中。${scope}${notes.length > 0 ? `；${notes.join('；')}` : ''}。\n`
        + '先确认大小写与拼写，或去掉 glob 放宽范围；也可能是这段文字确实不在仓库里。';
    }
    const tail = notes.length > 0 ? `\n\n—— ${scope}；${notes.join('；')}` : `\n\n—— ${scope}`;
    return `search-content "${query}"：${state.matches.length} 条命中\n\n${state.matches.join('\n')}${tail}`;
  }
}
