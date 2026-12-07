/**
 * prune.ts —— 历史与产物的批量治理（`dsh prune`）
 *
 * 定位：`dsh trace remove` 是逐条手删，本命令补上"按期清历史、按账对产物"的批量面。
 * 安全姿态是双闸门：**默认 dry-run 只报告不删除**，真删必须显式 --apply；删除范围只到
 * 会话记录与其 todo 侧车（同 trace remove 的纪律，**永远不碰 output/ 产物**）——产物侧
 * 只做账实核对：账上有行而盘上无文件叫"幽灵行"，仅报告不销账；盘上有文件而账上无名才
 * 是 --orphans 的删除对象。目录定位沿用 trace 族的约定：不读 config，靠 --outputdir，
 * 让治理动作在没有凭据的环境里也能跑。
 */
import { readdir, stat, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { listTraces } from '../trace/reader.js';
import { TraceRecorder } from '../trace/recorder.js';
import { readManifest } from '../implementations/tools/support/manifest.js';
import { projectRoot } from '../utils/project-root.js';
import { formatBytes } from '../utils/format.js';
import { stdoutStyle, writeAnswer } from '../utils/logger.js';

export interface PruneOptions {
  readonly outputDir?: string;   // trace 目录，缺省 "traces"
  readonly keepDays?: number;    // 会话过期阈值（天），缺省 30；0 = 全部过期
  readonly apply: boolean;       // false = 只预览
  readonly orphans: boolean;     // true = 产物账实核对模式
  readonly root?: string;        // 产物模式的根（缺省项目根；测试注入临时目录）
}

const DAY_MS = 86_400_000;

export async function runPrune(options: PruneOptions): Promise<void> {
  if (options.orphans) {await pruneArtifacts(options); return;}
  await pruneTraces(options);
}

/** 过期头一天算一天；mtime 缺失的异常文件不参与。 */
function ageDays(mtimeMs: number, nowMs: number): number {
  return Math.floor((nowMs - mtimeMs) / DAY_MS);
}

async function pruneTraces(options: PruneOptions): Promise<void> {
  const traceDir = resolve(options.outputDir ?? 'traces');
  const keepDays = options.keepDays ?? 30;
  const now = Date.now();
  const entries = await listTraces(traceDir);

  const expired: { sessionId: string; title: string; age: number; bytes: number }[] = [];
  for (const entry of entries) {
    const info = await stat(entry.filePath).catch(() => undefined);
    if (info === undefined) {continue;}
    const age = ageDays(info.mtimeMs, now);
    // keep-days 0 的语义是"全清"：不保留任何会话，含今天刚改动的。
    if (keepDays === 0 || age > keepDays) {expired.push({ sessionId: entry.sessionId, title: entry.title, age, bytes: info.size });}
  }

  // 无主侧车：todo 目录里存在、但上层没有同名会话文件（残留），同样按年龄清。
  const live = new Set(entries.map((e) => e.sessionId));
  const straySidecars: { path: string; age: number; bytes: number }[] = [];
  let sidecarNames: string[] = [];
  try {sidecarNames = await readdir(join(traceDir, 'todo'));} catch {/* 无 todo 目录 = 无残留 */}
  for (const name of sidecarNames) {
    if (!name.endsWith('.todo.json')) {continue;}
    const id = name.slice(0, -'.todo.json'.length);
    if (live.has(id)) {continue;}
    const path = join(traceDir, 'todo', name);
    const info = await stat(path).catch(() => undefined);
    if (info === undefined) {continue;}
    const age = ageDays(info.mtimeMs, now);
    if (keepDays === 0 || age > keepDays) {straySidecars.push({ path, age, bytes: info.size });}
  }

  const total = expired.reduce((n, e) => n + e.bytes, 0) + straySidecars.reduce((n, e) => n + e.bytes, 0);
  writeAnswer(`${stdoutStyle.teal('trace 治理')} ${options.apply ? '' : stdoutStyle.amber('（预览模式，--apply 才执行）')}`);
  writeAnswer(`目录 ${stdoutStyle.slate(traceDir)} · 保留最近 ${keepDays} 天`);

  if (expired.length === 0 && straySidecars.length === 0) {
    writeAnswer('没有超期项，无需处理。');
    return;
  }
  writeAnswer('');
  for (const item of expired) {
    writeAnswer(`  ${stdoutStyle.orchid(item.title)} ${stdoutStyle.slate(`(${item.sessionId.slice(0, 8)}…) ${item.age} 天前 · ${formatBytes(item.bytes)}`)}`);
  }
  for (const item of straySidecars) {
    writeAnswer(`  ${stdoutStyle.slate(`无主任务清单 ${item.path} · ${item.age} 天前 · ${formatBytes(item.bytes)}`)}`);
  }
  writeAnswer('');
  writeAnswer(`共 ${stdoutStyle.teal(`${expired.length + straySidecars.length} 个文件`)} · ${formatBytes(total)}${options.apply ? '' : '（未删除）'}`);

  if (!options.apply) {return;}
  const recorder = new TraceRecorder({ outputDir: traceDir });
  let removed = 0;
  for (const item of expired) {
    await recorder.removeTrace(item.sessionId);   // 会话文件与 todo 侧车一起走
    removed += 1;
  }
  for (const item of straySidecars) {
    await rm(item.path, { force: true });
    removed += 1;
  }
  writeAnswer(`已删除 ${stdoutStyle.green(`${removed} 个文件`)} · 释放 ${formatBytes(total)}`);
}

/** 产物账实核对：盘上有文件而账上无名 = 未入账文件；账上有行而盘上无文件 = 幽灵行。 */
async function pruneArtifacts(options: PruneOptions): Promise<void> {
  const root = resolve(options.root ?? projectRoot());
  const outDir = join(root, 'output');
  const entries = await readManifest(root);
  const listed = new Set(entries.map((e) => e.path));

  const unlisted: { path: string; bytes: number }[] = [];
  async function walk(dir: string): Promise<void> {
    let names: string[];
    try {names = await readdir(dir);} catch {return;}
    for (const name of names) {
      const full = join(dir, name);
      const info = await stat(full).catch(() => undefined);
      if (info === undefined) {continue;}
      if (info.isDirectory()) {await walk(full); continue;}
      const rel = `output/${full.slice(outDir.length + 1)}`.replaceAll('\\', '/');
      if (rel === 'output/manifest.jsonl') {continue;} // 账本自身永不是清理对象
      if (!listed.has(rel)) {unlisted.push({ path: rel, bytes: info.size });}
    }
  }
  await walk(outDir);

  let ghosts = 0;
  for (const entry of entries) {
    const info = await stat(join(root, entry.path)).catch(() => undefined);
    if (info === undefined) {ghosts += 1;}
  }

  const bytes = unlisted.reduce((n, e) => n + e.bytes, 0);
  writeAnswer(`${stdoutStyle.teal('产物账实核对')} ${options.apply ? '' : stdoutStyle.amber('（预览模式，--apply 才执行）')}`);
  writeAnswer(`账本 ${stdoutStyle.slate('output/manifest.jsonl')} · ${entries.length} 行 · 幽灵行 ${ghosts}（有账无实，只报告不销账）`);

  if (unlisted.length === 0) {
    writeAnswer('没有未入账文件。');
    return;
  }
  writeAnswer('');
  writeAnswer(`未入账文件（${unlisted.length} 个 · ${formatBytes(bytes)}）：`);
  for (const item of unlisted) {
    writeAnswer(`  ${stdoutStyle.slate(item.path)} · ${formatBytes(item.bytes)}`);
  }
  writeAnswer('');
  if (!options.apply) {
    writeAnswer('以上文件不在产物账本里——可能是手放的或旧版本遗留；确认后再 --apply。');
    return;
  }
  for (const item of unlisted) {
    await rm(join(root, item.path), { force: true });
  }
  writeAnswer(`已删除 ${stdoutStyle.green(`${unlisted.length} 个文件`)} · 释放 ${formatBytes(bytes)}`);
}
