/**
 * audit.ts —— 治理判定的唯一真相：什么东西超期、什么算残留、什么没入账
 *
 * 存在理由：这套删除范围规则一度被 `dsh prune`（src/cli/prune.ts）与面板治理页
 * （src/panel/api.ts）各写一遍，两份实现独立演化，其中一份把侧车文件名的切片参数
 * 写成了 `-'.todo.json.length'`（`.length` 误入引号，求值成 NaN），使"在册会话"判定
 * 恒假——面板的 `0=全清` 会把正在使用的会话清单当残留删掉。**删除类判定的重复不是
 * 冗余，是事故温床**：改一处漏一处，而后果是删文件且不可回退。这里收口成一份，
 * 两边只剩呈现与执行时机。
 *
 * 边界：只扫描、只分类，既不打印也不删除。写 stdout/stderr 归 utils/logger 专属；
 * 删除动作在 apply.ts（与预览分离，好让"默认 dry-run"这条安全姿态由调用方掌握）。
 * 也不读配置、不读时钟——`now` 与 `keepDays` 都是入参，缺省值只在这里命名一次。
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { listTraces } from '../trace/reader.js';
import { readManifest } from '../implementations/tools/support/manifest.js';

/** 会话保留天数缺省：CLI `--keep-days` 与面板 `?keep=` 共用的同一个默认值。 */
export const DEFAULT_KEEP_DAYS = 30;
/** todo 侧车后缀：判定"无主"与还原会话 id 都以它为准，写错即误删，故只此一处。 */
export const SIDECAR_SUFFIX = '.todo.json';
const DAY_MS = 86_400_000;

/** 产物账本自身永远不是清理对象（删账本就等于删掉"什么算孤儿"的依据）；导出供执行层复查。 */
export const MANIFEST_PATH = 'output/manifest.jsonl';

export interface ExpiredSession {
  readonly id: string;        // 会话 id（= trace 文件名去后缀）
  readonly title: string;
  readonly filePath: string;
  readonly ageDays: number;
  readonly bytes: number;
}
export interface StraySidecar {
  readonly id: string;        // 侧车声称归属的会话 id
  readonly path: string;
  readonly ageDays: number;
  readonly bytes: number;
}
export interface UnlistedArtifact {
  readonly path: string;      // 相对 root 的路径（正斜杠），与账本同形
  readonly bytes: number;
}

export interface TraceAudit {
  readonly expired: readonly ExpiredSession[];
  readonly straySidecars: readonly StraySidecar[];
  /** 这两类合计字节（预览与释放量的口径同源，不在呈现层各算一遍）。 */
  readonly bytes: number;
}

export interface ArtifactAudit {
  readonly listed: number;
  readonly unlisted: readonly UnlistedArtifact[];
  /** 幽灵行 = 账上有行而盘上无可用文件；只报告，永不销账。 */
  readonly ghosts: number;
  readonly bytes: number;
}

/** 闲置天数按整天向下取整（"头一天算一天"）；缺省值的解释只在这里做一次。 */
export function ageDays(mtimeMs: number, nowMs: number): number {
  return Math.floor((nowMs - mtimeMs) / DAY_MS);
}

/** keepDays 的判定式：0 是"全清"（含今天刚改动的），不是"保留 0 天后再看年龄"。 */
function isExpired(age: number, keepDays: number): boolean {
  return keepDays === 0 || age > keepDays;
}

/**
 * 会话侧扫描：过期会话 + 无主侧车。
 * 侧车的"无主"以**在册会话 id**为准，而非"文件是否存在"——会话记录在而侧车在，
 * 是正常状态；会话记录不在而侧车在，才是残留。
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
 * 产物侧账实核对：盘上有文件而账上无名 = 未入账（--orphans 的删除对象）；
 * 账上有行而盘上不是可读文件 = 幽灵行（只报告）。
 * 幽灵判定按 `isFile()` 而不是"路径存在"：账本记的是产物，指向目录同样是无实。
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
