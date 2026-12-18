/**
 * apply.ts —— 治理的执行面：把 audit 的结论落成删除动作
 */
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TraceRecorder } from '../trace/recorder.js';
import { MANIFEST_PATH, type ArtifactAudit, type TraceAudit } from './audit.js';

/**
 * 删除过期会话与其无主侧车，返回删除的文件数。
 * 会话走 `TraceRecorder.removeTrace`，能连带清理该会话的 todo 侧车。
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
 * 第二道保险：即使调用方放入账本，也不执行对它的删除。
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
