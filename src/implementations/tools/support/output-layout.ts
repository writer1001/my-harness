/**
 * output-layout.ts —— 产出目录的布局规则（纯路径计算，不做 I/O）
 *
 * 解决的问题：下载/截图/生成的文件平铺在 output/ 下时，几十个工作产物会混成一堆，
 * 既难找也无法按类清理。规则由用户约定：**按类型分类；批量任务再单独成目录**——
 *   零散产物  output/<kind>/<file>
 *   批量任务  output/jobs/<job>/<kind>/<file>
 * kind 由扩展名（优先）或 MIME 类型推导，是"文件是什么"而非"来自哪个站"，
 * 因为使用者按类型找东西（图、音频、表格），不按来源找。
 */
import { extname } from 'node:path';
import { normalize } from 'node:path/posix';

/** 产出类别目录名（同时也是 manifest 里的 kind 字段取值）。 */
export type OutputKind =
  | 'images' | 'audio' | 'video' | 'docs' | 'data' | 'archives' | 'code' | 'text' | 'other';

const EXT_KINDS: Readonly<Record<string, OutputKind>> = {
  png: 'images', jpg: 'images', jpeg: 'images', gif: 'images', webp: 'images', svg: 'images',
  bmp: 'images', ico: 'images', heic: 'images', avif: 'images', tif: 'images', tiff: 'images',
  mp3: 'audio', wav: 'audio', flac: 'audio', m4a: 'audio', ogg: 'audio', oga: 'audio', opus: 'audio', aac: 'audio',
  mp4: 'video', mkv: 'video', webm: 'video', mov: 'video', avi: 'video', flv: 'video', m4v: 'video', wmv: 'video',
  pdf: 'docs', epub: 'docs', mobi: 'docs', azw3: 'docs', doc: 'docs', docx: 'docs',
  ppt: 'docs', pptx: 'docs', xls: 'docs', xlsx: 'docs', odt: 'docs', ods: 'docs',
  zip: 'archives', tar: 'archives', gz: 'archives', tgz: 'archives', bz2: 'archives',
  xz: 'archives', '7z': 'archives', rar: 'archives',
  // 注：`.ts` 在本项目语义下是 TypeScript 而非 MPEG-TS 切片（file-info 也读源码文件）。
  json: 'data', jsonl: 'data', ndjson: 'data', csv: 'data', tsv: 'data', xml: 'data',
  yaml: 'data', yml: 'data', toml: 'data', parquet: 'data', sqlite: 'data', db: 'data',
  md: 'text', txt: 'text', log: 'text', rst: 'text', adoc: 'text',
  ts: 'code', tsx: 'code', js: 'code', jsx: 'code', mjs: 'code', cjs: 'code', py: 'code',
  go: 'code', rs: 'code', java: 'code', c: 'code', h: 'code', cpp: 'code', sh: 'code', sql: 'code',
};

const MIME_KINDS: Readonly<Array<[RegExp, OutputKind]>> = [
  [/^image\//, 'images'],
  [/^audio\//, 'audio'],
  [/^video\//, 'video'],
  [/application\/(pdf|epub\+zip|vnd\.(oasis\.document|openxmlformats-officedocument))/, 'docs'],
  [/application\/(json|xml|x-ndjson|jsonlines|sqlite)/, 'data'],
  [/(json|xml|csv|parquet)(;|$)/, 'data'],
  [/application\/(zip|x-(gzipped|tar|7z-compressed|rar)|x-bzip2|x-xz|octet-stream$)/, 'archives'],
  [/text\/(html|markdown|plain|csv)/, 'text'],
];

/** 类别判定：显式 MIME 优先（服务端权威），其次扩展名；认不出一律 other。 */
export function classifyKind(filename: string, contentType?: string): OutputKind {
  const mime = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mime !== '' && mime !== 'application/octet-stream') {
    for (const [pattern, kind] of MIME_KINDS) {if (pattern.test(mime)) {return kind;}}
  }
  const ext = extname(filename).slice(1).toLowerCase();
  return EXT_KINDS[ext] ?? 'other';
}

/** 作业名清洗为安全目录段：仅留 [a-z0-9._-]，折叠分隔符，限 40 字符。 */
export function sanitizeJob(name: string): string {
  const cleaned = name.toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40)
    .replace(/[-.]+$/g, '');
  return cleaned === '' ? `job-${Date.now()}` : cleaned;
}

/** 文件名去歧义：只保留安全字符，避免路径分隔与控制字符混入。 */
function sanitizeBase(name: string): string {
  const cleaned = name.replace(/[\\/\0]/g, '').replace(/^\.+/, '').trim();
  return cleaned === '' ? `file-${Date.now()}` : cleaned.slice(0, 150);
}

export const JOB_ROOT = 'output/jobs';

/** 类别目录（相对项目根）：批量任务落在作业目录内，零散产物落在 output 下。 */
export function kindDir(kind: OutputKind, job?: string): string {
  return job !== undefined ? `${JOB_ROOT}/${job}/${kind}` : `output/${kind}`;
}

export interface PlanOutputInput {
  /** 目标文件名（来自 URL 或调用方给定） */
  readonly filename: string;
  /** 批量作业名（已 sanitize 或原始串，内部再清洗一次） */
  readonly job?: string;
  readonly contentType?: string;
}

/**
 * 规划产物的相对落点：`output[/jobs/<job>]/<kind>/<file>`。
 * 返回相对路径，供上层再经 resolveWithin 校验（护栏只有一处）。
 */
export function planOutputPath(input: PlanOutputInput): string {
  const base = sanitizeBase(input.filename);
  const kind = classifyKind(base, input.contentType);
  const job = input.job !== undefined ? sanitizeJob(input.job) : undefined;
  return `${kindDir(kind, job)}/${base}`;
}

/** 供 yt-dlp 用的目录模板（扩展名由它决定，故只到目录层）。 */
export function planMediaDir(kind: 'audio' | 'video', job?: string): string {
  return kindDir(kind, job !== undefined ? sanitizeJob(job) : undefined);
}

/**
 * 显式路径必须落在产物目录内：`output/` 或其子目录。
 *
 * 模型可以给 `filename`，但不该因此绕开布局规则——否则今天写 `work/`、明天写 `scratch/`，
 * 这些目录既不在面板文件白名单里，也不被治理扫描，却会躺在项目根被 `git add -A` 提交。
 * 拒绝而不是自动改写：模型看得见拒绝理由才能改正，静默重定向会让它以为自己写对了。
 */
export const OUTPUT_ROOT = 'output';

export function isInsideOutputRoot(relPath: string): boolean {
  // 先做词法归一（解析 . 与 ..，不访问文件系统），再判前缀：output/../work/x 归一后是
  // work/x，不再以 output/ 开头，穿越被函数自身拦下，不依赖调用方先过 safeRelativeFilename。
  // 前导 .. 超出根的（如 output/../../etc/x → ../etc/x）同样不以 output/ 开头，一并拒绝。
  const normalized = normalize(relPath.replaceAll('\\', '/').replace(/^\.\//, ''));
  return normalized === OUTPUT_ROOT || normalized.startsWith(`${OUTPUT_ROOT}/`);
}
