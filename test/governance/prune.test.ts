/**
 * prune.test.ts —— 批量治理命令的行为钉桩
 *
 * 钉三件要命的事：缺省必须只预览不删；apply 删除范围精确（超期会话+无主侧车，
 * 新会话与账本产物一根毫毛不少）；产物模式只删未入账文件、幽灵行永远只报告。
 * 产物根注入临时目录——绝不拿仓库真实 output/ 做删除实验。
 */
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPrune } from '../../src/cli/prune.js';
import { TraceRecorder } from '../../src/trace/recorder.js';
import { appendManifest } from '../../src/implementations/tools/support/manifest.js';
import { createMessage } from '../../src/implementations/session/index.js';

const dirs: string[] = [];
let written: string[] = [];

/** writeAnswer 走 stdout；劫持进程流收集正文（logger 模块级引用 process.stdout，替换其方法即生效）。 */
function captureStdout(): void {
  written = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown): boolean => {
    written.push(String(chunk));
    return true;
  });
}
const out = (): string => written.join('');
const DAY = 86_400_000;
const back = (days: number): Date => new Date(Date.now() - days * DAY);

beforeEach(async () => {
  captureStdout();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; traceDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'myharness-prune-'));
  dirs.push(root);
  const traceDir = join(root, 'traces');
  await mkdir(join(traceDir, 'todo'), { recursive: true });
  await mkdir(join(root, 'output', 'text'), { recursive: true });

  const rec = new TraceRecorder({ outputDir: traceDir });
  const oneRun = {
    type: 'run' as const, profileName: 'spider', startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:01.000Z', input: 'q', turns: 1, finishReason: 'stop', toolCallsCount: 0,
    messages: [createMessage({ role: 'user', content: 'q' }), createMessage({ role: 'assistant', content: 'a' })],
  };
  await rec.recordRun({ ...oneRun, sessionId: 'old' });
  await rec.recordRun({ ...oneRun, sessionId: 'fresh' });
  await rec.writeTodos('old', [{ content: '未完成', status: 'pending' }]);
  await writeFile(join(traceDir, 'todo', 'ghost.todo.json'), '[{"content":"无主","status":"pending"}]', 'utf8');

  // 产物：在册在盘 / 在册不在盘（幽灵）/ 在盘不在册（未入账）。
  await writeFile(join(root, 'output', 'text', 'listed.md'), '在册', 'utf8');
  await writeFile(join(root, 'output', 'text', 'unlisted.txt'), '未入账', 'utf8');
  await appendManifest(root, { at: '2026-01-01T00:00:00.000Z', via: 'file-write', url: 'write://a', path: 'output/text/listed.md', bytes: 2, kind: 'text' });
  await appendManifest(root, { at: '2026-01-01T00:00:00.000Z', via: 'file-download', url: 'http://x/gone.md', path: 'output/text/gone.md', bytes: 9, kind: 'text' });

  // 时间拨回：old 会话 40 天前、无主侧车 40 天前；fresh 保持现在。
  await utimes(join(traceDir, 'old.jsonl'), back(40), back(40));
  await utimes(join(traceDir, 'todo', 'old.todo.json'), back(40), back(40));
  await utimes(join(traceDir, 'todo', 'ghost.todo.json'), back(40), back(40));
  return { root, traceDir };
}

describe('dsh prune（trace 超期治理）', () => {
  it('缺省是预览：报告超期项但一个文件都不动', async () => {
    const { traceDir } = await fixture();
    await runPrune({ outputDir: traceDir, keepDays: 30, apply: false, orphans: false });
    expect(out()).toContain('预览');
    expect(out()).toContain('old');
    expect(out()).not.toContain('fresh（');   // 未超期不入列（标题列里不出现 fresh）
    const exists = async (p: string): Promise<boolean> => stat(p).then(() => true, () => false);
    expect(await exists(join(traceDir, 'old.jsonl'))).toBe(true);
    expect(await exists(join(traceDir, 'todo', 'ghost.todo.json'))).toBe(true);
  });

  it('--apply：只删超期会话与超期无主侧车，新会话与在册侧车完好', async () => {
    const { traceDir } = await fixture();
    await runPrune({ outputDir: traceDir, keepDays: 30, apply: true, orphans: false });
    const exists = async (p: string): Promise<boolean> => stat(p).then(() => true, () => false);
    expect(await exists(join(traceDir, 'old.jsonl'))).toBe(false);
    expect(await exists(join(traceDir, 'todo', 'old.todo.json'))).toBe(false); // 随会话一起走
    expect(await exists(join(traceDir, 'todo', 'ghost.todo.json'))).toBe(false);
    expect(await exists(join(traceDir, 'fresh.jsonl'))).toBe(true);
    expect(out()).toContain('已删除');
  });

  it('--keep-days 0 = 全部超期', async () => {
    const { traceDir } = await fixture();
    await runPrune({ outputDir: traceDir, keepDays: 0, apply: true, orphans: false });
    const exists = async (p: string): Promise<boolean> => stat(p).then(() => true, () => false);
    expect(await exists(join(traceDir, 'fresh.jsonl'))).toBe(false);
  });

  it('孤儿会话（父不在册）：预览列出并标注，--apply 连带清掉', async () => {
    const { traceDir } = await fixture();
    const rec = new TraceRecorder({ outputDir: traceDir });
    const oneRun = {
      type: 'run' as const, profileName: 'spider', startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z', input: 'q', turns: 1, finishReason: 'stop', toolCallsCount: 0,
      messages: [createMessage({ role: 'user', content: 'q' }), createMessage({ role: 'assistant', content: 'a' })],
    };
    await rec.recordRun({ ...oneRun, sessionId: 'orphan-parent' });
    await rec.recordRun({ ...oneRun, sessionId: 'orphan-child' });
    await rec.appendTitle('orphan-child', '子任务 · 调研', 'sub', 'orphan-parent');
    // 模拟父被非级联路径删除（手动 rm）：子还在，且保持新鲜。
    await rm(join(traceDir, 'orphan-parent.jsonl'), { force: true });

    await runPrune({ outputDir: traceDir, keepDays: 30, apply: false, orphans: false });
    expect(out()).toContain('子任务 · 调研');
    expect(out()).toContain('父不在册');
    const exists = async (p: string): Promise<boolean> => stat(p).then(() => true, () => false);
    expect(await exists(join(traceDir, 'orphan-child.jsonl'))).toBe(true);

    await runPrune({ outputDir: traceDir, keepDays: 30, apply: true, orphans: false });
    expect(await exists(join(traceDir, 'orphan-child.jsonl'))).toBe(false);
    expect(await exists(join(traceDir, 'fresh.jsonl'))).toBe(true);
  });
});

describe('dsh prune --orphans（产物账实核对）', () => {
  it('预览列出未入账文件并统计幽灵行，不删任何东西', async () => {
    const { root } = await fixture();
    await runPrune({ root, apply: false, orphans: true, outputDir: join(root, 'traces') });
    expect(out()).toContain('output/text/unlisted.txt');
    expect(out()).toContain('幽灵行 1');
    const raw = await readFile(join(root, 'output', 'manifest.jsonl'), 'utf8');
    expect(raw).toContain('gone.md'); // 幽灵行保留——只报告不销账
    expect(await stat(join(root, 'output', 'text', 'unlisted.txt')).then(() => true, () => false)).toBe(true);
  });

  it('--apply 只删未入账文件；在册文件与账本本体毫发无损', async () => {
    const { root } = await fixture();
    await runPrune({ root, apply: true, orphans: true, outputDir: join(root, 'traces') });
    const exists = async (p: string): Promise<boolean> => stat(p).then(() => true, () => false);
    expect(await exists(join(root, 'output', 'text', 'unlisted.txt'))).toBe(false);
    expect(await exists(join(root, 'output', 'text', 'listed.md'))).toBe(true);
    expect(await exists(join(root, 'output', 'manifest.jsonl'))).toBe(true);
    expect(out()).toContain('已删除 1 个文件');
  });
});
