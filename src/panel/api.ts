/**
 * api.ts —— 面板的数据装配
 *
 * 原则：只组合既有出口（trace reader/recorder、manifest、ResponseCache、path-safety、
 * cli 的呈现函数），不另立第二套数据语义——面板与 CLI 共用同一批函数，操作严格等价
 * （rename/remove 落到磁盘上与 `dsh trace rename/remove` 一字不差）。
 * 规模取向：本机自用、trace 数百个封顶，一切"每次全读"的实现都不设索引不缓存——
 * 秩序是用户管出来的，不是这里防出来的。
 */
import { createReadStream } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { extname, join, resolve, sep } from 'node:path';
import { applyEdits, modify } from 'jsonc-parser';
import { formatToolLabel, type TurnViewer } from '../cli/turn-view.js';
import { buildRuntime, runAndRecord } from '../app/runtime.js';
import { parseJsonc } from '../utils/jsonc.js';
import { bytesToMb, hoursToMs, mbToBytes, msToHours, HOUR_MS, type ResolvedConfig } from '../config/loader.js';
import { ResponseCache } from '../implementations/cache/index.js';
import { DocumentReadTool } from '../implementations/tools/fs/document-read-tool.js';
import { withinRoot } from '../implementations/tools/support/path-safety.js';
import { readManifest, type ManifestEntry } from '../implementations/tools/support/manifest.js';
import { latestTitle, listTraces, readTraceFile, readTodos, resolveTracePath } from '../trace/reader.js';
import { TraceRecorder, type TraceRunRecord } from '../trace/recorder.js';
import { cleanTitle, TITLE_MAX_WIDTH } from '../app/title.js';
import { extractText } from '../core/agent-loop/index.js';
import { mergeUsage } from '../utils/usage.js';
import { reviewContext, type ContextReview } from '../observability/context-review.js';
import { displayWidth } from '../utils/display.js';
import { renderMarkdown } from './sanitize.js';
import type { CacheConfig, LLMProvider, Message, TokenUsage } from '../types/index.js';

/** 面板运行所需的一切外部位置与装配素材（main 从 ResolvedConfig 组装；测试自造）。 */
export interface PanelContext {
  readonly traceDir: string;
  readonly root: string;       // /api/file 的白名单根（项目根）
  readonly cache: CacheConfig;
  readonly config: ResolvedConfig;   // 面板内跑任务（runTurn）要完整的装配配置
  readonly configPath: string;       // 设置界面的读/写目标（与启动时 loadConfig 同一路径）
  readonly presetDir?: string;       // profiles 目录（缺省 'profiles'，相对 root/进程）
  readonly llm?: LLMProvider;        // 测试注入：有则代替 config.llmProviders 建路由
}

// —— 会话列表 ——

export interface SessionSummary {
  readonly sessionId: string;
  readonly title: string;
  readonly profile: string;
  readonly status: string;          // 末次 run 的 finishReason（''=无 run）
  readonly runs: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly usage?: TokenUsage;
  readonly modifiedAt: string;
  /** 子代理会话的父 id：列表里标记来源并可回跳（非子会话缺席）。 */
  readonly parentSession?: string;
}

/** 分页/筛选的统一参数与结果（全走 query 参数，无 JS 也能翻页筛选）。 */
export interface PageQuery {
  readonly q?: string | undefined;
  readonly page?: number | undefined;
}
export interface Paged<T> {
  readonly rows: readonly T[];
  readonly total: number;
  readonly page: number;   // 1 起
  readonly pages: number;
  readonly facets?: Record<string, readonly string[]>;  // 筛选项（来自未过滤全集）
}

function paginate<T>(all: readonly T[], query: PageQuery, size: number): Paged<T> {
  const pages = Math.max(1, Math.ceil(all.length / size));
  const page = Math.min(Math.max(1, query.page ?? 1), pages);
  return { rows: all.slice((page - 1) * size, page * size), total: all.length, page, pages };
}

/** 会话查询：q（标题/提问/最终回复）+ status/profile 精确筛 + 分页；先全量后筛（自用规模）。 */
export type SessionSort = 'recent' | 'tokens' | 'turns' | 'calls';

export async function querySessions(
  ctx: PanelContext, query: PageQuery & {
    status?: string | undefined; profile?: string | undefined; sort?: SessionSort | undefined;
  },
): Promise<Paged<SessionSummary>> {
  // withRecords：listTraces 已经逐行解析过每个文件，这里直接复用，首屏不再二次全量读。
  // 仍是"每次请求全量重读、不建索引不做进程内缓存"的既定规模取向，只是不重复劳动。
  const entries = await listTraces(ctx.traceDir, { withRecords: true });
  const needle = query.q?.trim().toLowerCase() ?? '';
  const all: SessionSummary[] = [];
  const matched: SessionSummary[] = [];
  for (const entry of entries) {
    const records = entry.records ?? await readTraceFile(entry.filePath);
    const runs = records.filter((r): r is TraceRunRecord => r.type === 'run');
    let usage: TokenUsage | undefined;
    let turns = 0;
    let toolCalls = 0;
    let profile = '';
    for (const run of runs) {
      usage = mergeUsage(usage, run.usage);
      turns += run.turns;
      toolCalls += run.toolCallsCount ?? 0;
      profile = run.profileName;
    }
    const summary: SessionSummary = {
      sessionId: entry.sessionId,
      title: entry.title,
      profile,
      status: runs.at(-1)?.finishReason ?? '',
      runs: runs.length,
      turns,
      toolCalls,
      ...(usage !== undefined ? { usage } : {}),
      modifiedAt: entry.modifiedAt,
      ...(entry.parentSession !== undefined ? { parentSession: entry.parentSession } : {}),
    };
    all.push(summary);   // facets 取自**未过滤全集**；只往 matched 塞会让下拉永远空
    if (query.status !== undefined && query.status !== '' && summary.status !== query.status) {continue;}
    if (query.profile !== undefined && query.profile !== '' && summary.profile !== query.profile) {continue;}
    if (needle !== '' && !matchesQuery(summary, runs, needle)) {continue;}
    matched.push(summary);
  }
  const facets = {
    statuses: [...new Set(all.map((s) => s.status).filter((x) => x !== ''))].sort(),
    profiles: [...new Set(all.map((s) => s.profile).filter((x) => x !== ''))].sort(),
  };
  const by: Readonly<Record<SessionSort, (a: SessionSummary, b: SessionSummary) => number>> = {
    recent: (a, b) => b.modifiedAt.localeCompare(a.modifiedAt),
    tokens: (a, b) => (b.usage?.totalTokens ?? 0) - (a.usage?.totalTokens ?? 0),
    turns: (a, b) => b.turns - a.turns,
    calls: (a, b) => b.toolCalls - a.toolCalls,
  };
  return { ...paginate(matched.sort(by[query.sort ?? 'recent'] ?? by.recent), query, 20), facets };
}

function matchesQuery(summary: SessionSummary, runs: readonly TraceRunRecord[], needle: string): boolean {
  if (summary.title.toLowerCase().includes(needle)) {return true;}
  for (const run of runs) {
    if (run.input.toLowerCase().includes(needle)) {return true;}
    for (const message of run.messages) {
      if (message.role === 'assistant' && extractText(message).toLowerCase().includes(needle)) {return true;}
    }
  }
  return false;
}

// —— 时间线 ——

export interface ToolPill {
  readonly callId: string;
  readonly name: string;
  readonly label: string;      // 参数摘要（与 CLI 播报同源：formatToolLabel）
  toolIndex: number;           // 结果消息的全局下标（懒加载路由用；构造期回填）
  bytes: number;               // 结果体量（构造期回填）
  readonly folded: boolean;    // run 水位：模型当时看到的是 stub 而非全文
}

export type TimelineItem =
  | { readonly kind: 'run-head'; readonly startedAt: string; readonly input: string; readonly turns: number; readonly finishReason: string; readonly toolCalls: number; readonly usage?: TokenUsage }
  | { readonly kind: 'user'; readonly index: number; readonly text: string }
  | { readonly kind: 'assistant'; readonly index: number; readonly html?: string; readonly pills: readonly ToolPill[] }
  | { readonly kind: 'compact'; readonly summary: string; readonly keepRecent: number }
  | { readonly kind: 'fold-note'; readonly index: number; readonly text: string; readonly label: string; readonly bytes: number };

export interface Timeline {
  readonly sessionId: string;
  readonly title: string;
  readonly items: readonly TimelineItem[];
  /** 离线上下文体检：与 `dsh trace review` 共用 observability 的口径，不在面板另算一遍。 */
  readonly review: ContextReview;
}

/** 会话时间线：文件不存在返回 null。assistant 的调用与其 tool 结果合成"药丸"挂在调用下。 */
export async function timeline(ctx: PanelContext, sessionId: string): Promise<Timeline | null> {
  const records = await readTraceFileSafe(ctx, sessionId);
  if (records === null) {return null;}
  // 标题规则（最后一条 meta 生效）住在 trace/reader，面板不再重述一遍
  const title = latestTitle(records) ?? sessionId;
  const items: TimelineItem[] = [];
  let index = 0;                      // 全部 run messages 摊平后的全局下标（懒加载定位键）
  // callId → 药丸对象本身：结果回来原地回填，省掉"回头扫 items 找那条 assistant"的二次查找
  const pending = new Map<string, ToolPill>();
  let foldedSet = new Set<string>();
  for (const record of records) {
    if (record.type === 'meta') {continue;}
    if (record.type === 'compact') {items.push({ kind: 'compact', summary: record.summary, keepRecent: record.keepRecent}); continue;}
    foldedSet = new Set(record.folded ?? []);
    items.push({
      kind: 'run-head', startedAt: record.startedAt, input: record.input,
      turns: record.turns, finishReason: record.finishReason, toolCalls: record.toolCallsCount ?? 0,
      ...(record.usage !== undefined ? { usage: record.usage } : {}),
    });
    for (const message of record.messages) {
      const at = index;
      index += 1;
      if (message.role === 'user') {items.push({ kind: 'user', index: at, text: extractText(message) }); continue;}
      if (message.role === 'assistant') {
        const pills: ToolPill[] = [];
        for (const call of message.toolCalls ?? []) {
          const pill: ToolPill = {
            callId: call.id, name: call.name, label: formatToolLabel(call.name, call.arguments),
            toolIndex: -1, bytes: 0, folded: foldedSet.has(call.id),
          };
          pending.set(call.id, pill);
          pills.push(pill);
        }
        const text = extractText(message);
        items.push({
          kind: 'assistant', index: at,
          ...(text !== '' ? { html: renderMarkdown(text) } : {}),
          pills,
        });
        continue;
      }
      if (message.role === 'system') { continue; }
      // tool：回填到发起它的那条 assistant 药丸（pending 里存的就是对象本身，O(1) 定位）
      const callId = message.toolCallId ?? '';
      const pill = pending.get(callId);
      const part = message.content.find((p) => p.type === 'tool_result');
      const bytes = part?.type === 'tool_result' ? part.content.length : 0;
      if (pill !== undefined) {
        pill.toolIndex = at;
        pill.bytes = bytes;
      } else {
        // 找不到调用记录（旧 trace/异常）：独立展示，避免内容凭空消失
        items.push({ kind: 'fold-note', index: at, text: part?.type === 'tool_result' ? part.content.slice(0, 40) : '', label: 'tool', bytes });
      }
    }
  }
  return { sessionId, title, items, review: reviewContext(records) };
}

/**
 * 面板只认"会话 id"这一种形态，不认路径。
 *
 * 为什么在这一层挡而不是改 `resolveTracePath`：那个函数同时服务命令行的按文件定位
 * （`dsh trace show traces/x.jsonl`），路径形态在那里是合法用法。而面板的 id 来自 URL 段，
 * 解码后带 `..` 就能越出 traceDir 读写任意 `.jsonl`——同一个参数在两个边界上职责不同，
 * 于是由不可信入口自己收口。这与文件路由"双闸作用在归一化后的落点"是同一条纪律。
 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function sessionTracePath(ctx: PanelContext, sessionId: string): string | undefined {
  if (!SESSION_ID.test(sessionId)) {return undefined;}
  const target = resolveTracePath(sessionId, ctx.traceDir);
  return target.startsWith(`${resolve(ctx.traceDir)}${sep}`) ? target : undefined;
}

async function readTraceFileSafe(ctx: PanelContext, sessionId: string) {
  const target = sessionTracePath(ctx, sessionId);
  if (target === undefined) {return null;}
  try {
    return await readTraceFile(target);
  } catch {
    return null;
  }
}

/** 懒加载片段：按全局消息下标取正文（head>0 截断并标注总量）。 */
export async function messageSegment(
  ctx: PanelContext, sessionId: string, index: number, head: number,
): Promise<{ text: string; total: number; truncated: boolean; role: string } | null> {
  const records = await readTraceFileSafe(ctx, sessionId);
  if (records === null) {return null;}
  let cursor = 0;
  for (const record of records) {
    if (record.type !== 'run') {continue;}
    for (const message of record.messages) {
      if (cursor === index) {
        const part = message.content.find((p) => p.type === 'tool_result');
        const raw = part?.type === 'tool_result' ? part.content : extractText(message);
        const text = head > 0 ? raw.slice(0, head) : raw;
        return { text, total: raw.length, truncated: text.length < raw.length, role: message.role };
      }
      cursor += 1;
    }
  }
  return null;
}

// —— 会话操作（与 CLI 等价）——

export async function renameSession(ctx: PanelContext, sessionId: string, rawTitle: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (sessionTracePath(ctx, sessionId) === undefined) {return { ok: false, error: '会话不存在' };}
  const title = cleanTitle(rawTitle);
  if (title === undefined) {return { ok: false, error: '标题不能为空' };}
  if (displayWidth(title) > TITLE_MAX_WIDTH) {return { ok: false, error: `标题超出显示宽 ${TITLE_MAX_WIDTH} 列` };}
  await new TraceRecorder({ outputDir: ctx.traceDir }).appendMeta(sessionId, title, 'manual');
  return { ok: true };
}

export async function removeSession(ctx: PanelContext, sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const target = sessionTracePath(ctx, sessionId);
  if (target === undefined) {return { ok: false, error: '会话不存在' };}
  try {
    await stat(target);
  } catch {
    return { ok: false, error: '会话不存在' };
  }
  await new TraceRecorder({ outputDir: ctx.traceDir }).removeTrace(sessionId);
  return { ok: true };
}

// —— 产物账本 ——

export interface FileRow extends ManifestEntry {
  readonly viewer: 'image' | 'audio' | 'video' | 'pdf' | 'text' | 'docx' | 'other';
  /** 来源会话的已解析标题（无 meta 时退而显示 uuid）；旧账本行无 session 字段则缺省。 */
  readonly sessionTitle?: string;
}

const DOCX_EXT = new Set(['.docx', '.doc']);
/** 文本预览上限：整份读进内存再渲染，不设防则点开一个几十兆日志会把面板拖死。 */
const TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

/**
 * 产物查询：job/kind/via/session/关键词筛 + 分页（新记在前）。
 * **只列在盘文件**——产物页即现存清单；已删行不再灰显（筛选"存在性"因此无意义），
 * 账本历史仍由 CLI / 文件本体可查。来源会话解析成标题供回跳。
 */
export async function queryFiles(
  ctx: PanelContext, query: PageQuery & { job?: string | undefined; kind?: string | undefined; via?: string | undefined; session?: string | undefined },
): Promise<Paged<FileRow>> {
  const entries = await readManifest(ctx.root);
  const titles = new Map((await listTraces(ctx.traceDir)).map((e) => [e.sessionId, e.title]));
  const needle = query.q?.trim().toLowerCase() ?? '';
  const all: FileRow[] = [];
  for (const entry of entries) {
    const gate = panelPath(ctx, entry.path);
    const info = gate.ok ? await stat(gate.target).catch(() => undefined) : undefined;
    if (info === undefined || !info.isFile()) {continue;}
    all.push({
      ...entry, viewer: viewerOf(entry.path, entry.contentType),
      ...(entry.session !== undefined ? { sessionTitle: titles.get(entry.session) ?? entry.session } : {}),
    });
  }
  const matched = all.filter((row) => {
    if (query.job !== undefined && query.job !== '' && (row.job ?? '（零散）') !== query.job) {return false;}
    if (query.kind !== undefined && query.kind !== '' && row.kind !== query.kind) {return false;}
    if (query.via !== undefined && query.via !== '' && row.via !== query.via) {return false;}
    if (query.session !== undefined && query.session !== '' && (row.session ?? '') !== query.session) {return false;}
    return needle === '' || row.path.toLowerCase().includes(needle) || row.url.toLowerCase().includes(needle);
  });
  const facets = {
    jobs: [...new Set(all.map((r) => r.job ?? '（零散）'))].sort(),
    kinds: [...new Set(all.map((r) => r.kind))].sort(),
    vias: [...new Set(all.map((r) => r.via))].sort(),
  };
  return { ...paginate(matched.reverse(), query, 30), facets };
}

/** 删产物文件本体（账本行保留→列表自动灰显"账实不符"）；白名单同 serveFile。 */
export async function removeArtifact(ctx: PanelContext, relPath: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = panelPath(ctx, relPath);
  if (!gate.ok) {return { ok: false, error: gateMessage(gate.reason) };}
  await rm(gate.target, { force: true });
  return { ok: true };
}

export interface InputFileRow {
  readonly path: string;   // 相对项目根（input/…）
  readonly bytes: number;
  readonly modifiedAt: string;
  readonly viewer: FileRow['viewer'];
}

/** input/ 目录清单（递归列文件）：用户导入素材的浏览入口。 */
export async function queryInput(ctx: PanelContext): Promise<readonly InputFileRow[]> {
  const base = join(ctx.root, 'input');
  const out: InputFileRow[] = [];
  async function walkDir(dir: string): Promise<void> {
    let names: string[];
    try {names = await readdir(dir);}
    catch {return;}
    for (const name of names.sort()) {
      const full = join(dir, name);
      const info = await stat(full).catch(() => undefined);
      if (info === undefined) {continue;}
      if (info.isDirectory()) {await walkDir(full); continue;}
      const rel = `input/${full.slice(base.length + 1)}`.replaceAll('\\', '/');
      out.push({ path: rel, bytes: info.size, modifiedAt: info.mtime.toISOString(), viewer: viewerOf(rel) });
    }
  }
  await walkDir(base);
  return out;
}

/**
 * 文件路由允许的顶层目录——.env / config.json / .cache 从路由层面就够不着。
 * memory 在内：它是用户自己的知识资产（默认进版本库），面板要能翻看与清理。
 */
const ALLOWED_TOP = new Set(['output', 'input', 'docs', 'profiles', 'memory']);

export interface PanelPathOk { readonly ok: true; readonly target: string }
export interface PanelPathDeny { readonly ok: false; readonly reason: 'outside' | 'notallowed' }
export type PanelPath = PanelPathOk | PanelPathDeny;

/**
 * 面板文件路由的成品闸门：**两级校验都作用在归一化之后的落点上**。
 * 先 withinRoot（不得越项目根），再要求落点仍在某个白名单顶层之内。
 * 只判原始串首段是错的——`output/../config.json` 首段合法、落点却在项目根，
 * 于是一切白名单外的秘密（apiKey、.env）都能借白名单目录横移读出、删掉。
 */
export function panelPath(ctx: PanelContext, rel: string): PanelPath {
  const gate = withinRoot(ctx.root, rel);
  if (!gate.ok) {return { ok: false, reason: 'outside' };}
  const top = gate.target.slice(ctx.root.length + 1).split('/')[0] ?? '';
  if (!ALLOWED_TOP.has(top)) {return { ok: false, reason: 'notallowed' };}
  return { ok: true, target: gate.target };
}

/** 拒绝原因 → 给用户看的一句话（读/写/删三处同口径）。 */
export function gateMessage(reason: PanelPathDeny['reason']): string {
  return reason === 'outside' ? '越出了项目根目录' : '该文件不在面板白名单目录内';
}

export function viewerOf(path: string, contentType?: string): FileRow['viewer'] {
  const ext = extname(path).toLowerCase();
  const mime = contentType ?? '';
  if (mime.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif'].includes(ext)) {return 'image';}
  if (mime.startsWith('audio/') || ['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.opus', '.aac'].includes(ext)) {return 'audio';}
  if (mime.startsWith('video/') || ['.mp4', '.webm', '.mkv', '.mov', '.avi'].includes(ext)) {return 'video';}
  if (ext === '.pdf') {return 'pdf';}
  if (DOCX_EXT.has(ext)) {return 'docx';}
  if (mime.startsWith('text/') || ['.txt', '.md', '.json', '.jsonl', '.csv', '.tsv', '.log', '.xml', '.html', '.htm', '.xhtml', '.yaml', '.yml', '.toml', '.ts', '.js', '.mjs', '.py', '.sh', '.sql'].includes(ext)) {return 'text';}
  return 'other';
}

/** 文件路由的响应头基线：nosniff 防纯文本被嗅成 HTML。 */
const PLAIN_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/plain; charset=utf-8',
  'x-content-type-options': 'nosniff',
};

/**
 * 流式文件响应（带单段 Range）：`<video>/<audio>` 拖动进度条依赖 206，这是硬前提。
 * 落点越界/不在白名单顶层一律 403；不存在 404。
 */
export async function serveFile(
  ctx: PanelContext, relPath: string, rangeHeader: string | undefined,
  write: (status: number, headers: Record<string, string>, body: NodeJS.ReadableStream) => void,
): Promise<void> {
  const gate = panelPath(ctx, relPath);
  if (!gate.ok) {write(403, PLAIN_HEADERS, streamText(gateMessage(gate.reason))); return;}
  const target = gate.target;
  const info = await stat(target).catch(() => undefined);
  if (info === undefined || !info.isFile()) {write(404, { 'content-type': 'text/plain; charset=utf-8' }, streamText('文件不存在')); return;}

  const headers: Record<string, string> = {
    'content-type': MIME.get(extname(relPath).toLowerCase()) ?? 'application/octet-stream',
    'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
  };
  let start = 0;
  let end = info.size - 1;
  // 两侧全空的 `bytes=-` 不是合法区间：当成"没有 Range"发整份，而不是发一个覆盖全文件的 206。
  let range = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader ?? '');
  if (range !== null && range[1] === '' && range[2] === '') {range = null;}
  if (range !== null) {
    const rawStart = Number.parseInt(range[1] ?? '', 10);
    const rawEnd = Number.parseInt(range[2] ?? '', 10);
    if (Number.isFinite(rawStart) && range[1] !== '') {start = rawStart;}
    else if (Number.isFinite(rawEnd) && range[2] !== '') {start = Math.max(0, info.size - rawEnd);} // 后缀范围 bytes=-N
    if (Number.isFinite(rawEnd) && range[1] !== '' && range[2] !== '') {end = Math.min(rawEnd, info.size - 1);}
    if (start > end || start >= info.size) {
      write(416, { 'content-range': `bytes */${info.size}` }, streamText('range 越界'));
      return;
    }
    write(206, { ...headers, 'content-range': `bytes ${start}-${end}/${info.size}`, 'content-length': String(end - start + 1) }, createReadStream(target, { start, end }));
    return;
  }
  write(200, { ...headers, 'content-length': String(info.size) }, createReadStream(target));
}

function streamText(text: string): NodeJS.ReadableStream {
  return Readable.from([text]);
}

const MIME = new Map<string, string>([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'],
  // 这张表与 viewerOf 的扩展名清单必须同一口径：viewer 说是 image 而这里没 MIME，
  // 响应就退化成 octet-stream，浏览器直接下载而不是在产物页里显示。
  ['.webp', 'image/webp'], ['.svg', 'image/svg+xml'], ['.ico', 'image/x-icon'],
  ['.bmp', 'image/bmp'], ['.avif', 'image/avif'],
  ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.flac', 'audio/flac'], ['.m4a', 'audio/mp4'],
  ['.ogg', 'audio/ogg'], ['.oga', 'audio/ogg'], ['.opus', 'audio/ogg'], ['.aac', 'audio/aac'],
  ['.mp4', 'video/mp4'], ['.webm', 'video/webm'], ['.mkv', 'video/x-matroska'], ['.mov', 'video/quicktime'], ['.avi', 'video/x-msvideo'],
  ['.pdf', 'application/pdf'],
  ['.json', 'application/json; charset=utf-8'], ['.jsonl', 'text/plain; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'], ['.md', 'text/plain; charset=utf-8'],
  ['.log', 'text/plain; charset=utf-8'], ['.csv', 'text/csv; charset=utf-8'],
  ['.ts', 'text/plain; charset=utf-8'], ['.js', 'text/plain; charset=utf-8'], ['.mjs', 'text/plain; charset=utf-8'],
  ['.py', 'text/plain; charset=utf-8'], ['.sh', 'text/plain; charset=utf-8'], ['.sql', 'text/plain; charset=utf-8'],
  ['.xml', 'text/plain; charset=utf-8'], ['.yaml', 'text/plain; charset=utf-8'], ['.yml', 'text/plain; charset=utf-8'],
  // HTML 产物按纯文本给：内容来自被爬页面，内联渲染等于把存储型脚本放到面板同源执行。
  ['.html', 'text/plain; charset=utf-8'], ['.htm', 'text/plain; charset=utf-8'], ['.xhtml', 'text/plain; charset=utf-8'],
]);

/** DOCX 文本预览：直接借道 document-read 工具（面板是高层，import 工具类合法）。
 * 入口必须先过 panelPath——工具自身的闸门只保证"在项目根内"，不含顶层白名单。 */
export async function docPreview(ctx: PanelContext, relPath: string): Promise<{ ok: boolean; text: string }> {
  if (!panelPath(ctx, relPath).ok) {return { ok: false, text: gateMessage('notallowed') };}
  const tool = new DocumentReadTool({ root: ctx.root });
  const result = await tool.execute({ filename: relPath }, { sessionId: 'panel' });
  return result.ok ? { ok: true, text: result.data } : { ok: false, text: result.error };
}

/** 文本/MD 文件查看（同样过白名单）：md 经网页 marked 渲染，其余纯文本。 */
export async function fileText(
  ctx: PanelContext, relPath: string,
): Promise<{ ok: true; kind: 'md' | 'text'; html?: string; text?: string } | { ok: false; reason: 'forbidden' | 'missing' | 'toolong' }> {
  const gate = panelPath(ctx, relPath);
  if (!gate.ok) {return { ok: false, reason: 'forbidden' };}
  const target = gate.target;
  const info = await stat(target).catch(() => undefined);
  if (info === undefined || !info.isFile()) {return { ok: false, reason: 'missing' };}
  if (info.size > TEXT_PREVIEW_MAX_BYTES) {return { ok: false, reason: 'toolong' };}
  const raw = await readFile(target, 'utf8');
  if (extname(relPath).toLowerCase() === '.md') {
    return { ok: true, kind: 'md', html: renderMarkdown(raw) };
  }
  return { ok: true, kind: 'text', text: raw };
}

// —— 缓存视图 ——

export interface CacheRow {
  readonly key: string;
  readonly label: string;
  readonly storedAt: number;
  readonly expiresAt: number;
  readonly bytes: number;
  readonly fresh: boolean;
}

/** 缓存"时间点"筛选窗口：写入时刻距现在多久以内（比"新鲜/过期"的状态筛更贴近意图）。 */
const SINCE_MS: Readonly<Record<string, number>> = {
  '1h': HOUR_MS, '6h': 6 * HOUR_MS, '24h': 24 * HOUR_MS, '7d': 7 * 24 * HOUR_MS,
};

export async function queryCache(ctx: PanelContext, query: PageQuery & { since?: string | undefined }): Promise<Paged<CacheRow>> {
  const all = await new ResponseCache(ctx.cache).list();
  const needle = query.q?.trim().toLowerCase() ?? '';
  const windowMs = query.since !== undefined ? SINCE_MS[query.since] : undefined;
  const floor = windowMs !== undefined ? Date.now() - windowMs : undefined;
  const matched = all.filter((r) => {
    if (floor !== undefined && r.storedAt < floor) {return false;}
    return needle === '' || r.label.toLowerCase().includes(needle);
  });
  return paginate(matched, query, 25);
}

export async function cacheEntry(ctx: PanelContext, key: string) {
  return new ResponseCache(ctx.cache).raw(key);
}
export async function cacheClear(ctx: PanelContext): Promise<number> {
  return new ResponseCache(ctx.cache).clear();
}
export async function cacheRemoveOne(ctx: PanelContext, key: string): Promise<boolean> {
  return new ResponseCache(ctx.cache).remove(key);
}

// —— todo 视图 ——

export interface TodoRow {
  readonly sessionId: string;
  readonly title: string;
  readonly todos: readonly { content: string; status: string }[];
}

export async function todoRows(ctx: PanelContext): Promise<readonly TodoRow[]> {
  let names: string[];
  try {names = await readdir(join(ctx.traceDir, 'todo'));}
  catch {return [];}
  const out: TodoRow[] = [];
  for (const name of names) {
    if (!name.endsWith('.todo.json')) {continue;}
    const sessionId = name.slice(0, -('.todo.json'.length));
    const todos = await readTodos(ctx.traceDir, sessionId) ?? [];
    if (todos.length === 0) {continue;} // 不变式：空清单不落盘；历史残留的 `[]` 文件直接跳过
    const records = await readTraceFileSafe(ctx, sessionId);
    out.push({ sessionId, title: latestTitle(records ?? []) ?? sessionId, todos });
  }
  return out;
}

// —— 面板内运行（网页版 prompt：非流式，一次请求一轮任务）——

export type RunOutcome = { readonly ok: true; readonly sessionId: string } | { readonly ok: false; readonly error: string };

/** 播报收集器：runAndRecord 要 TurnViewer，面板无终端可写——note 收集起来随响应报告。 */
function collectViewer(): TurnViewer & { readonly notes: readonly string[] } {
  const notes: string[] = [];
  return {
    notes,
    onEvent: () => {/* 面板不展示轮内过程；刷新后的 trace 就是全量事实 */},
    note: (text: string): void => {notes.push(text);},
    finish: () => {/* 总结行由页面刷新后的 run-head 承担 */},
  };
}

/**
 * 跑一轮任务 = `dsh prompt` / `dsh continue` 的网页等价：现场装配 runtime → runAndRecord → 丢弃。
 * 不持长驻会话态——史实在 trace，每轮重放（continue 同源路径），面板与 CLI 永远一致。
 * 同会话并发双跑由路由层的忙碌集拦截（这里不管）；signal 来自请求断开，用户关页即弃本轮。
 */
export async function runTurn(
  ctx: PanelContext, o: { sessionId?: string; profile?: string; text: string }, signal?: AbortSignal,
): Promise<{ outcome: RunOutcome; notes: readonly string[] }> {
  const viewer = collectViewer();
  try {
    const runtime = await buildRuntime(ctx.config, {
      ...(o.sessionId !== undefined ? { restoreSessionId: o.sessionId } : {}),
      ...(o.profile !== undefined ? { profile: o.profile } : {}),
      ...(ctx.llm !== undefined ? { llm: ctx.llm } : {}),
      ...(ctx.presetDir !== undefined ? { presetDir: ctx.presetDir } : {}),
    });
    const result = await runAndRecord(runtime, o.text, viewer, undefined, signal);
    if (result.finishReason === 'error') {
      return { outcome: { ok: false, error: result.error ?? '运行失败（见 trace）' }, notes: viewer.notes };
    }
    if (result.finishReason === 'cancelled') {
      return { outcome: { ok: false, error: '本轮被取消（客户端已断开）' }, notes: viewer.notes };
    }
    return { outcome: { ok: true, sessionId: runtime.session.id }, notes: viewer.notes };
  } catch (error: unknown) {
    return { outcome: { ok: false, error: error instanceof Error ? error.message : String(error) }, notes: viewer.notes };
  }
}

/** profile 名清单（新会话运行的下拉项）；目录缺失回退 config.profile 单项。 */
export async function listProfiles(ctx: PanelContext): Promise<readonly string[]> {
  try {
    // resolve 而非 join：presetDir 允许绝对路径（装配方可直接指向 profiles 目录），
    // join(root, '/abs/profiles') 会拼出 root/abs/profiles，静默落回 fallback 掩盖真错。
    return (await readdir(resolve(ctx.root, ctx.presetDir ?? 'profiles')))
      .filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length)).sort();
  } catch {
    return [ctx.config.profile];
  }
}

// —— 配置页（config.json 的显示与局部回写）——

/** 面板侧对 config.cache 块的人用单位视图（小时/MB；运行态换算见 recomputeCacheConfig）。 */
export interface CacheSettingsView {
  readonly enabled: boolean;
  readonly ttlHours: number;
  readonly maxEntries: number;
  readonly maxMb: number;
  readonly dir: string;
}

/** 把表单值同步进运行态 CacheConfig（与 loader 同换算；dir 不热改）。 */
export function recomputeCacheConfig(base: CacheConfig, v: Record<string, string | number | boolean>): CacheConfig {
  return {
    ...base,
    ...(v['enabled'] !== undefined ? { enabled: v['enabled'] === true || v['enabled'] === 'true' } : {}),
    ...(v['ttlHours'] !== undefined ? { ttlMs: hoursToMs(Number(v['ttlHours'])) } : {}),
    ...(v['maxEntries'] !== undefined ? { maxEntries: Number(v['maxEntries']) } : {}),
    ...(v['maxMb'] !== undefined ? { maxBytes: mbToBytes(Number(v['maxMb'])) } : {}),
  };
}

export interface ProviderView {
  readonly type: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly keyMask: string;   // 密钥永不过线明文：面板只显示末四位
  readonly vision: boolean;
  readonly tools: boolean;    // 原生函数调用能力；false = 装配时套文本协议兜底
  readonly cacheControl: boolean;  // Anthropic 显式缓存断点（D2）
}

export interface ConfigView {
  readonly providers: readonly ProviderView[];
  readonly defaults: { maxTurns: number; temperature: number; topP: number; maxTokens: number; toolFreshTurns: number; toolTimeoutMs: number; maxParallelTools: number };
  readonly crawl: { robots: string; cookiesPath: string; session: boolean };
  readonly network: { proxy: string };
  readonly trace: { autoTitle: boolean };
  readonly cache: CacheSettingsView;
  readonly profile: string;
  readonly traceDir: string;
}

/**
 * 密钥只露末四位，且只在密钥本身长到"露出来不构成泄漏"时露（导出供单测钉住这条边界）。
 * 原先无条件 slice(-4)：一把 4 字符的 key 会被显示成 "••••abcd"，即全文明文。
 */
export function maskKey(key: string): string {
  if (key === '') {return '（未配）';}
  return key.length > 8 ? `••••${key.slice(-4)}` : '••••';
}

/** 原文件值优先、缺字段回退已解析配置——设置页展示的即"当前生效"。 */
export async function configView(ctx: PanelContext): Promise<ConfigView> {
  let raw: Record<string, unknown> = {};
  try {
    const doc: unknown = parseJsonc(await readFile(ctx.configPath, 'utf8'));
    if (typeof doc === 'object' && doc !== null) {raw = doc as Record<string, unknown>;}
  } catch {/* 不可读时全走已解析值 */}
  const group = (key: string): Record<string, unknown> => {
    const v = raw[key];
    return typeof v === 'object' && v !== null ? v as Record<string, unknown> : {};
  };
  const num = (v: unknown, fallback: number): number => typeof v === 'number' ? v : fallback;
  const rd = group('defaults');
  const rc = group('cache');
  const rcr = group('crawl');
  const rn = group('network');
  const rt = group('trace');
  const d = ctx.config.defaults;
  const rawProviders = Array.isArray(raw['llmProviders'])
    ? raw['llmProviders'] as Array<Record<string, unknown>>
    : [];
  return {
    providers: rawProviders.length > 0
      ? rawProviders.map((p) => ({
        type: String(p['type'] ?? ''), baseUrl: String(p['baseUrl'] ?? ''), model: String(p['model'] ?? ''),
        keyMask: maskKey(typeof p['apiKey'] === 'string' ? p['apiKey'] : ''), vision: p['supportsVision'] === true,
        tools: p['supportsTools'] !== false, cacheControl: p['cacheControl'] === true,
      }))
      : ctx.config.llmProviders.map((p) => ({
        type: p.type, baseUrl: p.baseUrl, model: p.model, keyMask: maskKey(p.apiKey), vision: p.supportsVision,
        tools: p.supportsTools, cacheControl: p.cacheControl,
      })),
    defaults: {
      maxTurns: num(rd['maxTurns'], d.maxTurns), temperature: num(rd['temperature'], d.temperature),
      topP: num(rd['topP'], d.topP), maxTokens: num(rd['maxTokens'], d.maxTokens),
      toolFreshTurns: num(rd['toolFreshTurns'], d.toolFreshTurns),
      toolTimeoutMs: num(rd['toolTimeoutMs'], d.toolTimeoutMs),
      maxParallelTools: num(rd['maxParallelTools'], d.maxParallelTools),
    },
    crawl: {
      robots: typeof rcr['robots'] === 'string' ? rcr['robots'] : ctx.config.crawlRobots,
      cookiesPath: typeof rcr['cookiesPath'] === 'string' ? rcr['cookiesPath'] : ctx.config.crawlCookiesPath ?? '',
      session: typeof rcr['session'] === 'boolean' ? rcr['session'] : ctx.config.crawlSession,
    },
    trace: { autoTitle: typeof rt['autoTitle'] === 'boolean' ? rt['autoTitle'] : ctx.config.traceAutoTitle },
    network: { proxy: typeof rn['proxy'] === 'string' ? rn['proxy'] : ctx.config.networkProxy ?? '' },
    cache: {
      enabled: typeof rc['enabled'] === 'boolean' ? rc['enabled'] : ctx.cache.enabled,
      ttlHours: num(rc['ttlHours'], msToHours(ctx.cache.ttlMs)),
      maxEntries: num(rc['maxEntries'], ctx.cache.maxEntries),
      maxMb: num(rc['maxMb'], bytesToMb(ctx.cache.maxBytes)),
      dir: typeof rc['dir'] === 'string' ? rc['dir'] : ctx.cache.dir,
    },
    profile: typeof raw['profile'] === 'string' ? raw['profile'] : ctx.config.profile,
    traceDir: typeof raw['traceDir'] === 'string' ? raw['traceDir'] : ctx.traceDir,
  };
}

/** 可写字段白名单与校验（与 config/schema 同规：面板写出去的值下次加载必须合法）。 */
type Validator = (raw: string | undefined) => { ok: true; value: string | number | boolean } | { ok: false; error: string };
const int = (min: number, label: string): Validator => (raw) => {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min ? { ok: true, value: n } : { ok: false, error: `${label} 需为 ≥${min} 的整数` };
};
const float = (min: number, label: string): Validator => (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? { ok: true, value: n } : { ok: false, error: `${label} 需为 ≥${min} 的数字` };
};
const text = (required: boolean, label: string): Validator => (raw) => {
  const v = (raw ?? '').trim();
  return v === '' ? (required ? { ok: false, error: `${label} 不能为空` } : { ok: true, value: v }) : { ok: true, value: v };
};
const bool: Validator = (raw) => ({ ok: true, value: raw === 'true' });
const oneOf = (...allow: string[]): Validator => (raw) => {
  const v = raw ?? '';
  return allow.includes(v) ? { ok: true, value: v } : { ok: false, error: `只能为 ${allow.join('/')}` };
};
/** 代理串：空=删除该键（直连）；非空必须是 http(s) 绝对 URL——与 config/schema 同规。 */
const proxyUrl: Validator = (raw) => {
  const v = (raw ?? '').trim();
  if (v === '') {return { ok: true, value: v };}
  if (!URL.canParse(v)) {return { ok: false, error: 'proxy 需为绝对 URL' };}
  const protocol = new URL(v).protocol;
  return protocol === 'http:' || protocol === 'https:'
    ? { ok: true, value: v }
    : { ok: false, error: 'proxy 只支持 http:// 或 https://（socks 不被 Node fetch 支持）' };
};

const FIELD_RULES: Readonly<Record<string, Validator>> = {
  'defaults.maxTurns': int(1, 'maxTurns'),
  'defaults.temperature': float(0, 'temperature'),
  'defaults.topP': float(0, 'topP'),
  'defaults.maxTokens': int(1, 'maxTokens'),
  'defaults.toolFreshTurns': int(0, 'toolFreshTurns'),
  'defaults.toolTimeoutMs': int(0, 'toolTimeoutMs'),
  'defaults.maxParallelTools': int(1, 'maxParallelTools'),
  'crawl.robots': oneOf('respect', 'ignore'),
  'crawl.cookiesPath': text(false, 'cookiesPath'),
  'crawl.session': bool,
  'network.proxy': proxyUrl,
  'trace.autoTitle': bool,
  'cache.enabled': bool,
  'cache.ttlHours': float(0.01, 'ttlHours'),
  'cache.maxEntries': int(1, 'maxEntries'),
  'cache.maxMb': float(0.01, 'maxMb'),
  'cache.dir': text(true, 'dir'),
  'profile': text(true, 'profile'),
  'traceDir': text(true, 'traceDir'),
};

export interface ConfigPatchItem { readonly path: string; readonly value: string | number | boolean }

/** 面板上"清空即不配"的可选字符串字段：空写要删键而非写入空串。 */
const DELETE_ON_EMPTY = new Set(['crawl.cookiesPath', 'network.proxy']);

/**
 * jsonc modify **逐字段局部修补**回写：未触字段（含注释/键序/密钥）逐字节不动。
 * 先全部校验后写盘（任一非法 → 整单拒，不留半套修改）。
 * 参数只取 configPath：写配置不需要整个面板上下文，收窄后单测能直接递一个路径。
 */
export async function saveConfig(
  ctx: Pick<PanelContext, 'configPath'>, form: Record<string, string>,
): Promise<{ ok: true; patched: readonly ConfigPatchItem[] } | { ok: false; error: string }> {
  const patched: ConfigPatchItem[] = [];
  for (const [field, rule] of Object.entries(FIELD_RULES)) {
    if (!(field in form)) {continue;}
    const r = rule(form[field]);
    if (!r.ok) {return { ok: false, error: `${field}：${r.error}` };}
    patched.push({ path: field, value: r.value });
  }
  if (patched.length === 0) {return { ok: false, error: '没有可保存的字段' };}
  let textDoc: string;
  try {textDoc = await readFile(ctx.configPath, 'utf8');}
  catch {return { ok: false, error: '配置文件不可读' };}
  const original = textDoc;
  const formatting = { eol: textDoc.includes('\r\n') ? '\r\n' : '\n', insertSpaces: true, tabSize: 2 };
  for (const item of patched) {
    // 空写 = 删键（这些字段 schema 是 min(1).optional()，写空串下次加载必爆）。
    const value = item.value === '' && DELETE_ON_EMPTY.has(item.path) ? undefined : item.value;
    const edits = modify(textDoc, item.path.split('.'), value, { formattingOptions: formatting });
    if (edits.length === 0) {return { ok: false, error: `无法定位配置项 ${item.path}` };}
    textDoc = applyEdits(textDoc, edits);
    // 子键删完后的空对象要一并抹掉：给用户留个 "network": {} 是噪声，也是一次无意义的 diff。
    // 只处理两段式路径：第一段才是父键（单段顶层键本身就是被删对象）。
    const [parentKey, leafKey] = item.path.split('.');
    if (value === undefined && leafKey !== undefined && parentKey !== undefined) {
      const doc: unknown = parseJsonc(textDoc);
      const parent = typeof doc === 'object' && doc !== null
        ? (doc as Record<string, unknown>)[parentKey]
        : undefined;
      if (typeof parent === 'object' && parent !== null && Object.keys(parent).length === 0) {
        textDoc = applyEdits(textDoc, modify(textDoc, [parentKey], undefined, { formattingOptions: formatting }));
      }
    }
  }
  await writeFile(ctx.configPath, restoreTrailingNotes(original, textDoc), 'utf8');
  return { ok: true, patched };
}

/**
 * 把被新增键挤跑的行尾注释归位。
 *
 * jsonc 在对象末尾插新键时，以"最后一个属性的行尾"为插入点，于是原本属于末键的
 * `// 说明` 会被顶到新键（或它的收尾括号）后面——值与语法都对，读起来却成了张冠李戴。
 * 面板是用户改配置的主入口，注释错位会逐次累积，因此插完就把它贴回原键行。
 * 只处理"键行→行尾注释"这一形态；注释本就在位则不动。
 */
function restoreTrailingNotes(before: string, after: string): string {
  const bl = before.split(/\r?\n/);
  const al = after.split(/\r?\n/);
  const eol = after.includes('\r\n') ? '\r\n' : '\n';
  const notes: Array<{ key: string; note: string }> = [];
  for (const line of bl) {
    const m = /^\s*"([^"]+)".*\S\s+(\/\/.*)$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) {notes.push({ key: m[1], note: m[2] });}
  }
  if (notes.length === 0) {return after;}
  for (const { key, note } of notes) {
    const keyIdx = al.findIndex((l) => l.trimStart().startsWith(`"${key}"`));
    if (keyIdx < 0 || al[keyIdx]?.includes(note) === true) {continue;}
    const drift = al.findIndex((l) => l.includes(note));
    if (drift < 0) {continue;}
    al[drift] = (al[drift] ?? '').replace(/\s*\/\/.*$/, '');
    al[keyIdx] = `${(al[keyIdx] ?? '').trimEnd()}  ${note}`;
  }
  return al.join(eol);
}

/**
 * 运行态热同步：能安全就地生效的立即生效（defaults/trace/crawl/cache/network.proxy 换算/新会话默认 profile）；
 * traceDir 与 cache.dir 改的是"目录位置"——正在浏览的页与已建索引会错位，标注重启生效。
 * network.proxy 就地只作用于浏览器与外部下载器（装配时传参）；全局 fetch 认的是进程启动前的
 * 环境变量，改完需重启面板才能作于 web-fetch 一类（UI 已标注）。
 */
export function applyLiveConfig(ctx: PanelContext, patched: readonly ConfigPatchItem[]): PanelContext {
  let cache = ctx.cache;
  let defaults = ctx.config.defaults;
  let config: ResolvedConfig = ctx.config;
  let traceAutoTitle = ctx.config.traceAutoTitle;
  let crawlRobots = ctx.config.crawlRobots;
  let crawlCookiesPath = ctx.config.crawlCookiesPath;
  let crawlSession = ctx.config.crawlSession;
  let networkProxy = ctx.config.networkProxy;
  for (const { path, value } of patched) {
    const v = String(value);
    if (path.startsWith('defaults.')) {
      const key = path.slice('defaults.'.length) as keyof typeof defaults;
      defaults = { ...defaults, [key]: Number(value) };
    } else if (path === 'trace.autoTitle') {traceAutoTitle = value === true;}
    else if (path === 'crawl.robots') {crawlRobots = v === 'ignore' ? 'ignore' : 'respect';}
    else if (path === 'crawl.cookiesPath') {crawlCookiesPath = v === '' ? undefined : v;}
    else if (path === 'crawl.session') {crawlSession = value === true;}
    else if (path === 'network.proxy') {networkProxy = v === '' ? undefined : v;}
    else if (path === 'profile') {config = { ...config, profile: v };}
    else if (path.startsWith('cache.')) {
      cache = recomputeCacheConfig(cache, { [path.slice('cache.'.length)]: value });
    }
  }
  // 可清除的键要先摘再装：条件展开遇到 undefined 时，旧值会从 ...config 里活着下来，
  // 于是"面板清空了但本轮仍然带着它"——写盘与内存态说谎，直到重启才对齐。
  const { crawlCookiesPath: staleCookies, networkProxy: staleProxy, ...fixed } = config;
  void staleCookies; void staleProxy;
  config = { ...fixed, defaults, traceAutoTitle, crawlRobots, crawlSession,
    ...(crawlCookiesPath !== undefined ? { crawlCookiesPath } : {}),
    ...(networkProxy !== undefined ? { networkProxy } : {}) };
  return { ...ctx, config, cache };
}

// —— 总览、导出、治理、能力（仪表盘与新增页面共用的数据出口）——

/** 首页仪表盘的聚合口径：一次 listTraces(withRecords) 算完，不另起第二套统计。 */
export interface OverviewStats {
  readonly sessions: number;
  readonly runs: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly usage?: TokenUsage;
  readonly artifacts: number;
  readonly artifactBytes: number;
  readonly cacheEntries: number;
  readonly cacheBytes: number;
  readonly recent: readonly SessionSummary[];
}

export async function overviewStats(ctx: PanelContext): Promise<OverviewStats> {
  const entries = await listTraces(ctx.traceDir, { withRecords: true });
  let runs = 0;
  let turns = 0;
  let toolCalls = 0;
  let usage: TokenUsage | undefined;
  const summaries: SessionSummary[] = [];
  for (const entry of entries) {
    const records = entry.records ?? [];
    const rs = records.filter((r): r is TraceRunRecord => r.type === 'run');
    let sessionUsage: TokenUsage | undefined;
    let sessionTurns = 0;
    let sessionCalls = 0;
    let profile = '';
    for (const run of rs) {
      runs += 1;
      sessionTurns += run.turns;
      sessionCalls += run.toolCallsCount ?? 0;
      profile = run.profileName;
      if (run.usage !== undefined) {sessionUsage = mergeUsage(sessionUsage, run.usage);}
    }
    turns += sessionTurns;
    toolCalls += sessionCalls;
    if (sessionUsage !== undefined) {usage = mergeUsage(usage, sessionUsage);}
    summaries.push({
      sessionId: entry.sessionId, title: entry.title, profile,
      status: rs.at(-1)?.finishReason ?? '', runs: rs.length, turns: sessionTurns, toolCalls: sessionCalls,
      modifiedAt: entry.modifiedAt,
      ...(sessionUsage !== undefined ? { usage: sessionUsage } : {}),
      ...(entry.parentSession !== undefined ? { parentSession: entry.parentSession } : {}),
    });
  }
  const listed = await readManifest(ctx.root);
  let artifacts = 0;
  let artifactBytes = 0;
  for (const row of listed) {
    const info = await stat(resolve(ctx.root, row.path)).catch(() => undefined);
    if (info === undefined) {continue;}
    artifacts += 1;
    artifactBytes += info.size;
  }
  const cacheStats = await new ResponseCache(ctx.cache).stats();
  return {
    sessions: entries.length, runs, turns, toolCalls,
    ...(usage !== undefined ? { usage } : {}),
    artifacts, artifactBytes, cacheEntries: cacheStats.entries, cacheBytes: cacheStats.bytes,
    recent: summaries.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, 6),
  };
}

/** 会话导出：从原始 trace 渲染成 Markdown，与页面呈现同语义，不把渲染后的 HTML 倒灌回文件。 */
export async function sessionMarkdown(ctx: PanelContext, sessionId: string): Promise<string | undefined> {
  const target = sessionTracePath(ctx, sessionId);
  if (target === undefined) {return undefined;}
  const records = await readTraceFile(target).catch(() => undefined);
  if (records === undefined || records.length === 0) {return undefined;}
  let title = sessionId;
  for (const record of records) {if (record.type === 'meta') {title = record.title;}}
  const lines: string[] = [`# ${title}`, '', `> 会话 ID：\`${sessionId}\`　·　由 dsh 导出`, ''];
  let n = 0;
  for (const record of records) {
    if (record.type !== 'run') {continue;}
    n += 1;
    const when = record.startedAt.replace('T', ' ').slice(0, 16);
    lines.push(`## 第 ${n} 轮 · ${when} · ${record.finishReason}`, '', `**提问**：${record.input}`, '');
    for (const message of record.messages) {
      if (message.role === 'user' || message.role === 'tool') {continue;}
      const parts: string[] = [];
      for (const part of message.content) {
        if (part.type === 'text' && part.text.trim() !== '') {parts.push(extractText({ ...message, content: [part] }));}
        else if (part.type === 'tool_calls') {
          for (const call of part.toolCalls) {parts.push(`- 工具调用 \`${call.name}\` ${JSON.stringify(call.arguments)}`);}
        }
      }
      if (parts.length > 0) {lines.push(...parts, '');}
    }
  }
  return lines.join('\n');
}

/** 治理预览口径与 `dsh prune` 一致：过期按 mtime 整天算，keepDays=0 表示全清。 */
export interface GovernanceItem { readonly id: string; readonly title: string; readonly ageDays: number; readonly bytes: number }
export interface GovernancePreview {
  readonly keepDays: number;
  readonly expired: readonly GovernanceItem[];
  readonly straySidecars: readonly { readonly path: string; readonly ageDays: number; readonly bytes: number }[];
  readonly unlisted: readonly { readonly path: string; readonly bytes: number }[];
  readonly ghosts: number;
  readonly totalBytes: number;
}
const DAY_MS = 86_400_000;
function ageDays(mtime: number, now: number): number {return Math.floor((now - mtime) / DAY_MS);}

export async function governancePreview(ctx: PanelContext, keepDays = 30): Promise<GovernancePreview> {
  const now = Date.now();
  const entries = await listTraces(ctx.traceDir);
  const expired: GovernanceItem[] = [];
  for (const entry of entries) {
    const info = await stat(entry.filePath).catch(() => undefined);
    if (info === undefined) {continue;}
    const age = ageDays(info.mtimeMs, now);
    if (keepDays === 0 || age > keepDays) {expired.push({ id: entry.sessionId, title: entry.title, ageDays: age, bytes: info.size });}
  }
  const live = new Set(entries.map((e) => e.sessionId));
  const straySidecars: Array<{ path: string; ageDays: number; bytes: number }> = [];
  let names: string[] = [];
  try {names = await readdir(join(ctx.traceDir, 'todo'));} catch {/* 无 todo 目录 = 无残留 */}
  for (const name of names) {
    if (!name.endsWith('.todo.json') || live.has(name.slice(0, -'.todo.json'.length))) {continue;}
    const path = join(ctx.traceDir, 'todo', name);
    const info = await stat(path).catch(() => undefined);
    if (info === undefined) {continue;}
    const age = ageDays(info.mtimeMs, now);
    if (keepDays === 0 || age > keepDays) {straySidecars.push({ path, ageDays: age, bytes: info.size });}
  }
  const listed = await readManifest(ctx.root);
  const listedPaths = new Set(listed.map((e) => e.path));
  const unlisted: Array<{ path: string; bytes: number }> = [];
  const outDir = join(ctx.root, 'output');
  async function walk(dir: string): Promise<void> {
    let children: string[] = [];
    try {children = await readdir(dir);} catch {return;}
    for (const name of children) {
      const full = join(dir, name);
      const info = await stat(full).catch(() => undefined);
      if (info === undefined) {continue;}
      if (info.isDirectory()) {await walk(full); continue;}
      const rel = `output/${full.slice(outDir.length + 1)}`.replaceAll('\\', '/');
      if (rel === 'output/manifest.jsonl' || listedPaths.has(rel)) {continue;}
      unlisted.push({ path: rel, bytes: info.size });
    }
  }
  await walk(outDir);
  let ghosts = 0;
  for (const entry of listed) {
    if (await stat(resolve(ctx.root, entry.path)).then((s) => s.isFile()).catch(() => false) === false) {ghosts += 1;}
  }
  const totalBytes = expired.reduce((n, e) => n + e.bytes, 0)
    + straySidecars.reduce((n, e) => n + e.bytes, 0)
    + unlisted.reduce((n, e) => n + e.bytes, 0);
  return { keepDays, expired, straySidecars, unlisted, ghosts, totalBytes };
}

/** 治理执行：只删会话记录/todo 侧车与未入账产物；幽灵行只报告，永不销账（同 CLI 纪律）。 */
export async function applyGovernance(
  ctx: PanelContext, preview: GovernancePreview, scope: 'traces' | 'orphans',
): Promise<number> {
  let removed = 0;
  if (scope === 'traces') {
    const recorder = new TraceRecorder({ outputDir: ctx.traceDir });
    for (const item of preview.expired) {await recorder.removeTrace(item.id); removed += 1;}
    for (const item of preview.straySidecars) {await rm(item.path, { force: true }); removed += 1;}
  } else {
    for (const item of preview.unlisted) {await rm(resolve(ctx.root, item.path), { force: true }); removed += 1;}
  }
  return removed;
}

/** 角色能力视图：系统提示词摘要 + 工具清单，让面板把项目能力展示完整。 */
export interface ProfileView {
  readonly name: string;
  readonly summary: string;
  readonly tools: readonly string[];
  readonly maxTurns?: number;
  readonly maxChars?: number;
}
export async function profilesView(ctx: PanelContext): Promise<readonly ProfileView[]> {
  let names: string[] = [];
  const dir = resolve(ctx.root, ctx.presetDir ?? 'profiles');
  try {
    names = (await readdir(dir))
      .filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length)).sort();
  } catch {return [];}
  const out: ProfileView[] = [];
  for (const name of names) {
    let doc: Record<string, unknown> = {};
    try {
      const parsed: unknown = parseJsonc(await readFile(join(dir, `${name}.json`), 'utf8'));
      if (typeof parsed === 'object' && parsed !== null) {doc = parsed as Record<string, unknown>;}
    } catch {continue;}
    const tools = Array.isArray(doc['tools'])
      ? doc['tools'].map((t) => typeof t === 'string' ? t : (typeof t === 'object' && t !== null && 'name' in t ? String((t as Record<string, unknown>)['name']) : '')).filter((t) => t !== '')
      : [];
    const prompt = typeof doc['systemPrompt'] === 'string' ? doc['systemPrompt'].replace(/\s+/g, ' ').trim() : '';
    const context = typeof doc['context'] === 'object' && doc['context'] !== null ? doc['context'] as Record<string, unknown> : {};
    out.push({
      name, summary: prompt.slice(0, 180) + (prompt.length > 180 ? '…' : ''), tools,
      ...(typeof doc['maxTurns'] === 'number' ? { maxTurns: doc['maxTurns'] } : {}),
      ...(typeof context['maxChars'] === 'number' ? { maxChars: context['maxChars'] } : {}),
    });
  }
  return out;
}
