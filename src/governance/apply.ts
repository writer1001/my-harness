/**
 * apply.ts —— 治理的执行面：把 audit 的结论落成删除动作
 *
 * 与 audit.ts 分文件是有意的：预览（只读、可反复跑、默认发生）与执行（不可回退、必须
 * 显式要求）在安全姿态上是两回事，混在一个函数里就会出现"为了显示清单而顺手删了"。
 * 调用方负责闸门——CLI 要 `--apply`，面板要 POST——本模块只假定"传进来的清单已经被
 * 用户批准过"。
 */
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TraceRecorder } from '../trace/recorder.js';
import { MANIFEST_PATH, type ArtifactAudit, type TraceAudit } from './audit.js';

/**
 * 删除过期会话与其无主侧车，返回删除的文件数。
 * 会话走 `TraceRecorder.removeTrace`，因为它连带清理该会话的 todo 侧车——与
 * `dsh trace remove` 同一条通路，不另写一套删除语义。
 */
export async function applyTraceAudit(traceDir: string, audit: Pick<TraceAudit, 'expired' | 'straySidecars'>): Promise<number> {
  const recorder = new TraceRecorder({ outputDir: traceDir });
  let removed = 0;
  for (const item of audit.expired) {
    await recorder.removeTrace(item.id);
    removed += 1;
  }
  for (const item of audit.straySidecars) {
    await rm(item.path, { force: true });
    removed += 1;
  }
  return removed;
}

/**
 * 删除未入账产物，返回删除的文件数。
 * 账本自身是第二道保险：即使调用方喂进来的清单被上游改动过，这里也不执行对它的删除——
 * 删掉账本就再也说不清"什么算孤儿"。幽灵行同样不在清单里（audit 只报告不销账）。
 */
export async function applyArtifactAudit(root: string, audit: Pick<ArtifactAudit, 'unlisted'>): Promise<number> {
  let removed = 0;
  for (const item of audit.unlisted) {
    if (item.path === MANIFEST_PATH) {continue;}
    await rm(resolve(root, item.path), { force: true });
    removed += 1;
  }
  return removed;
}
