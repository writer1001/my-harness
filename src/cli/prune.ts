/**
 * prune.ts —— 历史与产物的批量治理（`dsh prune`）
 *
 * 定位：`dsh trace remove` 是逐条手删，本命令补上"按期清历史、按账对产物"的批量面。
 * 安全姿态是双闸门：**默认 dry-run 只报告不删除**，真删必须显式 --apply；删除范围只到
 * 会话记录与其 todo 侧车（同 trace remove 的纪律，**永远不碰 output/ 产物**）——产物侧
 * 只做账实核对：账上有行而盘上无文件叫"幽灵行"，仅报告不销账；盘上有文件而账上无名才
 * 是 --orphans 的删除对象。目录定位沿用 trace 族的约定：不读 config，靠 --outputdir，
 * 让治理动作在没有凭据的环境里也能跑。
 *
 * 本文件只负责呈现与闸门：哪些东西算超期/残留/未入账，判定住在 governance/audit.ts，
 * 删除动作住在 governance/apply.ts——面板治理页用的是同一份。删除范围规则写两遍迟早
 * 漂移（历史上真漂移过一次，代价是误删在用会话的清单），所以这里不保留第二份实现。
 */
import { resolve } from 'node:path';
import { auditArtifacts, auditTraces, DEFAULT_KEEP_DAYS } from '../governance/audit.js';
import { applyArtifactAudit, applyTraceAudit } from '../governance/apply.js';
import { DEFAULT_TRACE_DIR } from '../trace/index.js';
import { formatBytes } from '../utils/format.js';
import { projectRoot } from '../utils/project-root.js';
import { stdoutStyle, writeAnswer } from '../utils/logger.js';

export interface PruneOptions {
  readonly outputDir?: string;   // trace 目录，缺省 "traces"
  readonly keepDays?: number;    // 会话过期阈值（天），缺省 30；0 = 全部过期
  readonly apply: boolean;       // false = 只预览
  readonly orphans: boolean;     // true = 产物账实核对模式
  readonly root?: string;        // 产物模式的根（缺省项目根；测试注入临时目录）
}

export async function runPrune(options: PruneOptions): Promise<void> {
  if (options.orphans) {await pruneArtifacts(options); return;}
  await pruneTraces(options);
}

async function pruneTraces(options: PruneOptions): Promise<void> {
  const traceDir = resolve(options.outputDir ?? DEFAULT_TRACE_DIR);
  const keepDays = options.keepDays ?? DEFAULT_KEEP_DAYS;
  const audit = await auditTraces(traceDir, keepDays, Date.now());
  const { expired, straySidecars } = audit;

  writeAnswer(`${stdoutStyle.teal('trace 治理')} ${options.apply ? '' : stdoutStyle.amber('（预览模式，--apply 才执行）')}`);
  writeAnswer(`目录 ${stdoutStyle.slate(traceDir)} · 保留最近 ${keepDays} 天`);

  if (expired.length === 0 && straySidecars.length === 0) {
    writeAnswer('没有超期项，无需处理。');
    return;
  }
  writeAnswer('');
  for (const item of expired) {
    // 连带项（含孤儿）按入列原因标注，不用自身年龄——它的年龄不代表删除理由。
    let age = `${item.ageDays} 天前`;
    if (item.viaParent !== undefined) {
      age = item.orphan === true ? '父不在册 · 连带清理' : `随父 ${item.viaParent.slice(0, 8)}… 连带`;
    }
    writeAnswer(`  ${stdoutStyle.orchid(item.title)} ${stdoutStyle.slate(`(${item.id.slice(0, 8)}…) ${age} · ${formatBytes(item.bytes)}`)}`);
  }
  for (const item of straySidecars) {
    writeAnswer(`  ${stdoutStyle.slate(`无主任务清单 ${item.path} · ${item.ageDays} 天前 · ${formatBytes(item.bytes)}`)}`);
  }
  writeAnswer('');
  writeAnswer(`共 ${stdoutStyle.teal(`${expired.length + straySidecars.length} 个文件`)} · ${formatBytes(audit.bytes)}${options.apply ? '' : '（未删除）'}`);

  if (!options.apply) {return;}
  const removed = await applyTraceAudit(traceDir, audit);
  writeAnswer(`已删除 ${stdoutStyle.green(`${removed} 个文件`)} · 释放 ${formatBytes(audit.bytes)}`);
}

/** 产物账实核对：判定与删除都在 governance，这里只把账实结果念出来。 */
async function pruneArtifacts(options: PruneOptions): Promise<void> {
  const root = resolve(options.root ?? projectRoot());
  const audit = await auditArtifacts(root);

  writeAnswer(`${stdoutStyle.teal('产物账实核对')} ${options.apply ? '' : stdoutStyle.amber('（预览模式，--apply 才执行）')}`);
  writeAnswer(`账本 ${stdoutStyle.slate('output/manifest.jsonl')} · ${audit.listed} 行 · 幽灵行 ${audit.ghosts}（有账无实，只报告不销账）`);

  if (audit.unlisted.length === 0) {
    writeAnswer('没有未入账文件。');
    return;
  }
  writeAnswer('');
  writeAnswer(`未入账文件（${audit.unlisted.length} 个 · ${formatBytes(audit.bytes)}）：`);
  for (const item of audit.unlisted) {
    writeAnswer(`  ${stdoutStyle.slate(item.path)} · ${formatBytes(item.bytes)}`);
  }
  writeAnswer('');
  if (!options.apply) {
    writeAnswer('以上文件不在产物账本里——可能是手放的或旧版本遗留；确认后再 --apply。');
    return;
  }
  const removed = await applyArtifactAudit(root, audit);
  writeAnswer(`已删除 ${stdoutStyle.green(`${removed} 个文件`)} · 释放 ${formatBytes(audit.bytes)}`);
}
