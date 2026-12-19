/**
 * files.ts —— 产物与文件路由：账本视图、白名单闸门、流式响应、文本预览
 *
 * 闸门两级都作用在**归一化之后的落点**上：只判原始串首段是错的（`output/../config.json`
 * 首段合法、落点却在项目根），于是白名单外的秘密能借白名单目录横移读出。
 * HTML 产物按纯文本发：内容来自被爬页面，内联渲染等于把存储型脚本放到面板同源执行。
 */
import { createReadStream } from 'node:fs';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { extname, join, relative, resolve, sep } from 'node:path';
import { DocumentReadTool } from '../implementations/tools/fs/document-read-tool.js';
import { withinRoot } from '../implementations/tools/support/path-safety.js';
import { readManifest, type ManifestEntry } from '../implementations/tools/support/manifest.js';
import { listTraces } from '../trace/reader.js';
import { renderMarkdown } from './sanitize.js';
import type { PanelContext } from './context.js';
import { paginate, type PageQuery, type Paged } from './paging.js';

export interface FileRow extends ManifestEntry {
  readonly viewer: 'image' | 'audio' | 'video' | 'pdf' | 'text' | 'docx' | 'other';
  /** 来源会话的已解析标题（无 meta 时退而显示 uuid）；旧账本行无 session 字段则缺省。 */
  readonly sessionTitle?: string;
}

const DOCX_EXT = new Set(['.docx', '.doc']);

/** 文本预览的字符上限；全文读入内存后渲染，超出时截断以保护面板响应。 */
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
  // withinRoot 内部已 resolve(root)，这里必须同样归一后再取相对路径：
  // 直接按 ctx.root.length 切片，传入 "." 或带尾斜杠的 root 会让顶层判定错位。
  const relToRoot = relative(resolve(ctx.root), gate.target);
  // Windows 上 relative() 返回反斜杠分隔，必须按 sep 切（withinRoot 内部也已归一）。
  const top = relToRoot.split(sep)[0] ?? '';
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
