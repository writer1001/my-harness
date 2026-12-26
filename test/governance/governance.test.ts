/**
 * governance.test.ts —— 治理判定的单元钉桩
 *
 * 这里住的是"删除范围"的语义，错的后果是删掉不该删的文件且不可回退，所以每条规则都钉：
 * 超期与未超期、侧车的**双向**判定（在用的不算残留、无主的才算）、账实核对的三类结果、
 * 以及执行层对产物账本自身的第二道保险。
 * 一律用临时目录 + utimes 拨龄，绝不拿仓库真实 traces/ 或 output/ 做删除实验。
 */
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditArtifacts, auditTraces, DEFAULT_KEEP_DAYS, SIDECAR_SUFFIX } from '../../src/governance/audit.js';
import { applyArtifactAudit, applyTraceAudit } from '../../src/governance/apply.js';
import { appendManifest } from '../../src/implementations/tools/support/manifest.js';
import { TraceRecorder } from '../../src/trace/recorder.js';
import { createMessage } from '../../src/implementations/session/index.js';

const dirs: string[] = [];
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 0, 20, 12);
const back = (days: number): Date => new Date(NOW - days * DAY);
const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function traceFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'myharness-gov-'));
  dirs.push(root);
  const traceDir = join(root, 'traces');
  await mkdir(join(traceDir, 'todo'), { recursive: true });
  const rec = new TraceRecorder({ outputDir: traceDir });
  const oneRun = {
    type: 'run' as const, profileName: 'spider', startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:01.000Z', input: 'q', turns: 1, finishReason: 'stop', toolCallsCount: 0,
    messages: [createMessage({ role: 'user', content: 'q' }), createMessage({ role: 'assistant', content: 'a' })],
  };
  await rec.recordRun({ ...oneRun, sessionId: 'old' });
  await rec.recordRun({ ...oneRun, sessionId: 'fresh' });
  // 在册会话的侧车（正常状态）与无主侧车（残留）。
  await rec.writeTodos('fresh', [{ content: '进行中', status: 'pending' }]);
  await rec.writeTodos('old', [{ content: '未完成', status: 'pending' }]);
  await writeFile(join(traceDir, 'todo', `ghost${SIDECAR_SUFFIX}`), '[{"content":"无主","status":"pending"}]', 'utf8');
  await utimes(join(traceDir, 'old.jsonl'), back(40), back(40));
  await utimes(join(traceDir, 'todo', `old${SIDECAR_SUFFIX}`), back(40), back(40));
  await utimes(join(traceDir, 'todo', `ghost${SIDECAR_SUFFIX}`), back(40), back(40));
  // 一个非侧车文件与一个"看起来像侧车但后缀不全"的名字，都不该被当成残留。
  await writeFile(join(traceDir, 'todo', 'notes.json'), '{}', 'utf8');
  await writeFile(join(traceDir, 'todo', `almost.todo.json5`), '{}', 'utf8');
  return traceDir;
}

describe('auditTraces（会话侧判定）', () => {
  it('只列超期会话，未超期的不进清单', async () => {
    const traceDir = await traceFixture();
    const audit = await auditTraces(traceDir, 30, NOW);
    expect(audit.expired.map((e) => e.id)).toEqual(['old']);
    expect(audit.expired[0]?.title).toBeTruthy();
    expect(audit.bytes).toBeGreaterThan(0);
  });

  it('侧车双向判定：在册会话的侧车不算残留，无主的才算', async () => {
    const traceDir = await traceFixture();
    const audit = await auditTraces(traceDir, 30, NOW);
    const ids = audit.straySidecars.map((s) => s.id);
    expect(ids).toContain('ghost');       // 无主 → 残留
    expect(ids).not.toContain('old');     // 会话文件本身超期，但侧车不重复计
    expect(ids).not.toContain('fresh');   // 在用会话的清单，永远不该被删
  });

  it('keepDays=0 是全清，含今天刚写的会话', async () => {
    const traceDir = await traceFixture();
    const audit = await auditTraces(traceDir, 0, NOW);
    expect(audit.expired.map((e) => e.id).sort()).toEqual(['fresh', 'old']);
  });

  it('非侧车名与后缀不全的文件不入残留清单', async () => {
    const traceDir = await traceFixture();
    const audit = await auditTraces(traceDir, 30, NOW);
    expect(audit.straySidecars.map((s) => s.path)).not.toContain(join(traceDir, 'todo', 'notes.json'));
    expect(audit.straySidecars.some((s) => s.path.includes('almost.todo.json5'))).toBe(false);
  });

  it('缺省保留天数是 30，与 CLI 及面板的显示口径同源', () => {
    expect(DEFAULT_KEEP_DAYS).toBe(30);
  });
  it('父在则子保留：子会话不独立按龄清理，只在父本身过期时才连带过期', async () => {
    const traceDir = await mkdtemp(join(tmpdir(), 'myharness-gov-sub-'));
    dirs.push(traceDir);
    const rec = new TraceRecorder({ outputDir: traceDir });
    const oneRun = {
      type: 'run' as const, profileName: 'spider', startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z', input: 'q', turns: 1, finishReason: 'stop', toolCallsCount: 0,
      messages: [createMessage({ role: 'user', content: 'q' }), createMessage({ role: 'assistant', content: 'a' })],
    };
    await rec.recordRun({ ...oneRun, sessionId: 'parent' });
    await rec.recordRun({ ...oneRun, sessionId: 'child' });
    await rec.appendTitle('child', '子任务 · 调研', 'sub', 'parent');
    await utimes(join(traceDir, 'child.jsonl'), back(40), back(40));
    const auditLive = await auditTraces(traceDir, 30, NOW);
    expect(auditLive.expired.map((e) => e.id)).toEqual([]);
    await utimes(join(traceDir, 'parent.jsonl'), back(40), back(40));
    const auditParentGone = await auditTraces(traceDir, 30, NOW);
    expect(auditParentGone.expired.map((e) => e.id).sort()).toEqual(['child', 'parent']);
  });

  it('父过期而子新鲜：子连带入列，预览与执行的数目一致', async () => {
    const traceDir = await mkdtemp(join(tmpdir(), 'myharness-gov-cascade-'));
    dirs.push(traceDir);
    const rec = new TraceRecorder({ outputDir: traceDir });
    const oneRun = {
      type: 'run' as const, profileName: 'spider', startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z', input: 'q', turns: 1, finishReason: 'stop', toolCallsCount: 0,
      messages: [createMessage({ role: 'user', content: 'q' }), createMessage({ role: 'assistant', content: 'a' })],
    };
    await rec.recordRun({ ...oneRun, sessionId: 'parent' });
    await rec.recordRun({ ...oneRun, sessionId: 'child' });
    await rec.appendTitle('child', '子任务 · 调研', 'sub', 'parent');
    await utimes(join(traceDir, 'parent.jsonl'), back(40), back(40));
    const audit = await auditTraces(traceDir, 30, NOW);
    expect(audit.expired.map((e) => e.id).sort()).toEqual(['child', 'parent']);
    expect(audit.expired.find((e) => e.id === 'child')?.viaParent).toBe('parent');
    const removed = await applyTraceAudit(traceDir, audit);
    expect(removed).toBe(2);
    expect(await exists(join(traceDir, 'child.jsonl'))).toBe(false);
  });

  it('孤儿会话：父不在册即连带入列，不按自身年龄——否则孤儿永不过期', async () => {
    const traceDir = await mkdtemp(join(tmpdir(), 'myharness-gov-orphan-'));
    dirs.push(traceDir);
    const rec = new TraceRecorder({ outputDir: traceDir });
    const oneRun = {
      type: 'run' as const, profileName: 'spider', startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z', input: 'q', turns: 1, finishReason: 'stop', toolCallsCount: 0,
      messages: [createMessage({ role: 'user', content: 'q' }), createMessage({ role: 'assistant', content: 'a' })],
    };
    await rec.recordRun({ ...oneRun, sessionId: 'parent' });
    await rec.recordRun({ ...oneRun, sessionId: 'child' });
    await rec.appendTitle('child', '子任务 · 调研', 'sub', 'parent');
    await rm(join(traceDir, 'parent.jsonl'), { force: true });
    const audit = await auditTraces(traceDir, 30, NOW);
    expect(audit.expired.map((e) => e.id)).toEqual(['child']);
    expect(audit.expired[0]?.viaParent).toBe('parent');
    expect(audit.expired[0]?.orphan).toBe(true);
    const removed = await applyTraceAudit(traceDir, audit);
    expect(removed).toBe(1);
    expect(await exists(join(traceDir, 'child.jsonl'))).toBe(false);
  });
});

describe('auditArtifacts（产物账实核对）', () => {
  async function artifactFixture(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'myharness-gov-art-'));
    dirs.push(root);
    await mkdir(join(root, 'output', 'text'), { recursive: true });
    await writeFile(join(root, 'output', 'text', 'listed.md'), '在册', 'utf8');
    await writeFile(join(root, 'output', 'text', 'unlisted.txt'), '未入账', 'utf8');
    await mkdir(join(root, 'output', 'dir-only'), { recursive: true });
    await appendManifest(root, { at: '2026-01-01T00:00:00.000Z', via: 'file-write', url: 'write://a', path: 'output/text/listed.md', bytes: 2, kind: 'text' });
    await appendManifest(root, { at: '2026-01-01T00:00:00.000Z', via: 'file-download', url: 'http://x/gone.md', path: 'output/text/gone.md', bytes: 9, kind: 'text' });
    // 账上指向一个目录：不是可用文件，按幽灵行算。
    await appendManifest(root, { at: '2026-01-01T00:00:00.000Z', via: 'file-write', url: 'write://d', path: 'output/dir-only', bytes: 1, kind: 'text' });
    return root;
  }

  it('未入账的列出、在册的不列、账本自身永不入列', async () => {
    const root = await artifactFixture();
    const audit = await auditArtifacts(root);
    expect(audit.unlisted.map((u) => u.path)).toEqual(['output/text/unlisted.txt']);
    expect(audit.listed).toBe(3);
    expect(audit.unlisted.some((u) => u.path.includes('manifest.jsonl'))).toBe(false);
  });

  it('幽灵行 = 有账无实，含账目指向目录的情况', async () => {
    const root = await artifactFixture();
    const audit = await auditArtifacts(root);
    expect(audit.ghosts).toBe(2);
  });
});

describe('apply（执行面）', () => {
  it('删除范围与清单一致：会话随 removeTrace 连带侧车，无主侧车单独删', async () => {
    const traceDir = await traceFixture();
    const audit = await auditTraces(traceDir, 30, NOW);
    const removed = await applyTraceAudit(traceDir, audit);
    expect(removed).toBe(2);   // old.jsonl + ghost.todo.json
    expect(await exists(join(traceDir, 'old.jsonl'))).toBe(false);
    expect(await exists(join(traceDir, 'todo', `old${SIDECAR_SUFFIX}`))).toBe(false);
    expect(await exists(join(traceDir, 'todo', `ghost${SIDECAR_SUFFIX}`))).toBe(false);
    expect(await exists(join(traceDir, 'fresh.jsonl'))).toBe(true);
    expect(await exists(join(traceDir, 'todo', `fresh${SIDECAR_SUFFIX}`))).toBe(true);
  });

  it('执行层第二道保险：即使清单里被塞进账本自身，也不删它', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-gov-apply-'));
    dirs.push(root);
    await mkdir(join(root, 'output'), { recursive: true });
    const manifest = join(root, 'output', 'manifest.jsonl');
    await writeFile(manifest, '{}\n', 'utf8');
    await writeFile(join(root, 'output', 'x.txt'), 'x', 'utf8');
    const removed = await applyArtifactAudit(root, {
      unlisted: [{ path: 'output/manifest.jsonl', bytes: 3 }, { path: 'output/x.txt', bytes: 1 }],
    });
    expect(removed).toBe(1);
    expect(await exists(manifest)).toBe(true);
    expect(await exists(join(root, 'output', 'x.txt'))).toBe(false);
  });
});
