/**
 * audit.ts —— 治理判定：什么东西超期、什么算残留、什么没入账，只扫描、只分类。
 * 判定规则只住这一处：prune 与面板的治理页都用这里的结论。
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { listTraces } from '../trace/reader.js';
import { readManifest } from '../implementations/tools/support/manifest.js';

/** 会话保留天数缺省：CLI `--keep-days` 与面板治理页共用的同一个默认值。 */
export const DEFAULT_KEEP_DAYS = 30;
/** todo 侧车后缀：判定"无主"与从文件名还原会话 id 都以它为准。*/
export const SIDECAR_SUFFIX = '.todo.json';
const DAY_MS = 86_400_000;

/** 产物账本路径：账本不能是清理对象，导出供执行层复查。 */
export const MANIFEST_PATH = 'output/manifest.jsonl';

export interface ExpiredSession {
  /** 会话 id；删除与回跳都以它为键。 */
  readonly id: string;
  /** 会话标题：给人看的定位信息，同名歧义时靠它区分。 */
  readonly title: string;
  /** trace 文件路径（绝对）；删除动作直接用它，不再重新拼接。 */
  readonly filePath: string;
  /** 闲置天数。 */
  readonly ageDays: number;
  /** 文件体积。 */
  readonly bytes: number;
}
export interface StraySidecar {
  /** 侧车声称归属的会话 id。 */
  readonly id: string;
  /** 侧车文件路径（绝对）。 */
  readonly path: string;
  /** 闲置天数。 */
  readonly ageDays: number;
  /** 文件体积。 */
  readonly bytes: number;
}
export interface UnlistedArtifact {
  /** 相对项目根的路径。 */
  readonly path: string;
  /** 文件体积。 */
  readonly bytes: number;
}

export interface TraceAudit {
  /** 超期会话；prune 与面板的删除对象之一。 */
  readonly expired: readonly ExpiredSession[];
  /** 无主侧车；删除对象之二。 */
  readonly straySidecars: readonly StraySidecar[];
  /** 这两类合计字节。*/
  readonly bytes: number;
}

export interface ArtifactAudit {
  /** 账本在册行数。 */
  readonly listed: number;
  /** 盘上有文件而账上无名的对象；账本自身已排除。 */
  readonly unlisted: readonly UnlistedArtifact[];
  /** 幽灵行：账上有行而盘上无对应文件。 */
  readonly ghosts: number;
  /** 未入账文件合计体积： */
  readonly bytes: number;
}

/** 闲置天数按整天向下取整（头一天算一天）；now 是参数，判定可注入、可离线测。 */
export function ageDays(mtimeMs: number, nowMs: number): number {
  return Math.floor((nowMs - mtimeMs) / DAY_MS);
}

/** keepDays 的判定式：0 是"全清"。 */
function isExpired(age: number, keepDays: number): boolean {
  return keepDays === 0 || age > keepDays;
}

/**
 * 会话侧扫描：过期会话 + 无主侧车。
 * 侧车的"无主"以**在册会话 id**为准，而非"文件是否存在"。
 */
export async function auditTraces(traceDir: string, keepDays: number, now: number): Promise<TraceAudit> {
  const entries = await listTraces(traceDir);
  const expired: ExpiredSession[] = [];
  for (const entry of entries) {
    const info = await stat(entry.filePath).catch(() => undefined);
    if (info === undefined) {continue;}
    const age = ageDays(info.mtimeMs, now);
    if (isExpired(age, keepDays)) {expired.push({ id: entry.sessionId, title: entry.title, filePath: entry.filePath, ageDays: age, bytes: info.size });}
  }

  const live = new Set(entries.map((e) => e.sessionId));
  const straySidecars: StraySidecar[] = [];
  let names: string[] = [];
  try {names = await readdir(join(traceDir, 'todo'));} catch {/* 无 todo 目录 = 无残留可言 */}
  for (const name of names) {
    if (!name.endsWith(SIDECAR_SUFFIX)) {continue;}
    const id = name.slice(0, -SIDECAR_SUFFIX.length);
    if (live.has(id)) {continue;}
    const path = join(traceDir, 'todo', name);
    const info = await stat(path).catch(() => undefined);
    if (info === undefined) {continue;}
    const age = ageDays(info.mtimeMs, now);
    if (isExpired(age, keepDays)) {straySidecars.push({ id, path, ageDays: age, bytes: info.size });}
  }

  const bytes = expired.reduce((n, e) => n + e.bytes, 0) + straySidecars.reduce((n, e) => n + e.bytes, 0);
  return { expired, straySidecars, bytes };
}

/**
 * 产物侧账实核对。
 * 幽灵判定按 `isFile()` 而不是"路径存在"。
 */
export async function auditArtifacts(root: string): Promise<ArtifactAudit> {
  const outDir = join(root, 'output');
  const entries = await readManifest(root);
  const listedPaths = new Set(entries.map((e) => e.path));

  const unlisted: UnlistedArtifact[] = [];
  async function walk(dir: string): Promise<void> {
    let names: string[];
    try {names = await readdir(dir);} catch {return;}
    for (const name of names) {
      const full = join(dir, name);
      const info = await stat(full).catch(() => undefined);
      if (info === undefined) {continue;}
      if (info.isDirectory()) {await walk(full); continue;}
      const rel = `output/${full.slice(outDir.length + 1)}`.replaceAll('\\', '/');
      if (rel === MANIFEST_PATH || listedPaths.has(rel)) {continue;}
      unlisted.push({ path: rel, bytes: info.size });
    }
  }
  await walk(outDir);

  let ghosts = 0;
  for (const entry of entries) {
    const isFile = await stat(join(root, entry.path)).then((s) => s.isFile()).catch(() => false);
    if (!isFile) {ghosts += 1;}
  }

  const bytes = unlisted.reduce((n, e) => n + e.bytes, 0);
  return { listed: entries.length, unlisted, ghosts, bytes };
}
