import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TraceRecorder } from '../../src/trace/recorder.js';
import { listTraces, readTodos, readTraceFile, replayHistory, resolveTraceTarget } from '../../src/trace/reader.js';
import { createMessage } from '../../src/implementations/session/index.js';
import type { Message } from '../../src/types/index.js';

const created: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-title-'));
  created.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const msg = (role: Message['role'], text: string): Message => createMessage({ role, content: text });

const runRecord = {
  type: 'run' as const, sessionId: '', profileName: 'spider',
  startedAt: 'x', endedAt: 'x', input: '问', turns: 1, finishReason: 'stop',
  toolCallsCount: 0, messages: [msg('user', '问'), msg('assistant', '答')],
};

describe('TraceRecorder：默认序列名分配', () => {
  it('空目录 → session_1；已占用序号不受文件命名（uuid）影响', async () => {
    const dir = await tempDir();
    const rec = new TraceRecorder({ outputDir: dir });
    expect(await rec.nextDefaultTitle()).toBe('session_1');

    await rec.appendTitle('uuid-aaaa', '真正的标题', 'auto');
    await rec.recordRun({ ...runRecord, sessionId: 'uuid-aaaa' });
    expect(await rec.nextDefaultTitle()).toBe('session_1'); // 没有默认名被占用
  });

  it('取既有默认名最大序号 +1；文件删后序号释放可重用', async () => {
    const dir = await tempDir();
    const rec = new TraceRecorder({ outputDir: dir });
    await rec.appendTitle('a', 'session_2', 'default');
    await rec.recordRun({ ...runRecord, sessionId: 'a' });
    expect(await rec.nextDefaultTitle()).toBe('session_3');

    // 已存会话的名字不会因删除而改写（定名落盘）；释放的序号被新会话重用——
    // 不维护持久高水位（多一个状态文件/并发问题），列表出现空洞无害，重用同样无害。
    await rec.removeTrace('a');
    expect(await rec.nextDefaultTitle()).toBe('session_1');
  });
});

describe('listTraces withRecords（面板首屏复用同一次解析）', () => {
  it('缺省不带 records；开启后与 readTraceFile 逐条一致，且不改其它字段', async () => {
    const dir = await tempDir();
    const rec = new TraceRecorder({ outputDir: dir });
    await rec.appendTitle('s1', '标题', 'auto');
    await rec.recordRun({ ...runRecord, sessionId: 's1' });
    await rec.recordCompaction('s1', '摘要', 'anchor-1', 'summary-1');

    const bare = await listTraces(dir);
    expect(bare).toHaveLength(1);
    expect(bare[0]?.records).toBeUndefined();

    const withRec = await listTraces(dir, { withRecords: true });
    expect(withRec[0]?.records).toEqual(await readTraceFile(join(dir, 's1.jsonl')));
    expect(withRec[0]?.records?.map((r) => r.type)).toEqual(['meta', 'run', 'compact']);
    // 复用解析不影响列表本身的语义
    expect(withRec[0]?.title).toBe(bare[0]?.title);
    expect(withRec[0]?.userMessages).toBe(bare[0]?.userMessages);
  });
});

describe('会话标题：meta 驱动的 list 与定位', () => {
  it('listTraces 标题取最后一条 meta；无 meta 回退 sessionId；仅 meta 无 run 也列出', async () => {
    const dir = await tempDir();
    const rec = new TraceRecorder({ outputDir: dir });
    await rec.appendTitle('s1', 'session_1', 'default');
    await rec.recordRun({ ...runRecord, sessionId: 's1' });
    await rec.appendTitle('s1', 'B站热门抓取', 'auto');
    await rec.appendTitle('s2', '无run标题', 'manual'); // 只有 meta 也算记录（rename 中途态）

    const entries = await listTraces(dir);
    const s1 = entries.find((e) => e.sessionId === 's1');
    expect(s1?.title).toBe('B站热门抓取');
    expect(s1?.userMessages).toBe(1);

    const legacy = new TraceRecorder({ outputDir: dir });
    await legacy.recordRun({ ...runRecord, sessionId: 'uuid-x' });
    const again = await listTraces(dir);
    expect(again.find((e) => e.sessionId === 'uuid-x')?.title).toBe('uuid-x'); // 无 meta → 回退 ID
  });

  it('resolveTraceTarget：ID 优先 → 标题唯一命中 → 歧义 → 未找到', async () => {
    const dir = await tempDir();
    const rec = new TraceRecorder({ outputDir: dir });
    await rec.appendTitle('id-one', '同题', 'manual');
    await rec.recordRun({ ...runRecord, sessionId: 'id-one' });
    await rec.appendTitle('id-two', '同题', 'manual');
    await rec.recordRun({ ...runRecord, sessionId: 'id-two' });
    await rec.appendTitle('id-three', '独此', 'auto');
    await rec.recordRun({ ...runRecord, sessionId: 'id-three' });

    const byId = await resolveTraceTarget('id-one', dir);
    expect(byId !== null && byId.kind === 'id' && byId.sessionId).toBe('id-one');

    const byTitle = await resolveTraceTarget('独此', dir);
    expect(byTitle !== null && byTitle.kind === 'id' && byTitle.sessionId).toBe('id-three');

    const amb = await resolveTraceTarget('同题', dir);
    if (amb === null || amb.kind !== 'ambiguous') {throw new Error('期望歧义结果');}
    expect([...amb.candidates].sort()).toEqual(['id-one', 'id-two']);

    expect(await resolveTraceTarget('不存在', dir)).toBeNull();
  });

  it('removeTrace：trace 文件与 todo 侧车一起删；产物目录不碰', async () => {
    const dir = await tempDir();
    const rec = new TraceRecorder({ outputDir: dir });
    await rec.appendTitle('s9', 'session_9', 'default');
    await rec.recordRun({ ...runRecord, sessionId: 's9' });
    await rec.writeTodos('s9', [{ content: '事', status: 'pending' }]);
    await mkdir(join(dir, 'output'), { recursive: true });
    const outputFile = join(dir, 'output', 'manifest.jsonl');
    await writeFile(outputFile, '{}\n', 'utf8'); // 同目录树的"产物"

    await rec.removeTrace('s9');
    await expect(readFile(join(dir, 's9.jsonl'), 'utf8')).rejects.toThrow();
    await expect(readFile(join(dir, 'todo', 's9.todo.json'), 'utf8')).rejects.toThrow();
    // 产物保留（remove 只管历史，不管答案）。
    expect(await readFile(outputFile, 'utf8')).toBe('{}\n');
  });
});

describe('todo 侧车不变式：文件存在 ⇔ 清单非空', () => {
  it('空清单不落盘；曾有后清空则删文件；缺失时 readTodos 视为无', async () => {
    const dir = await tempDir();
    const rec = new TraceRecorder({ outputDir: dir });
    await rec.writeTodos('s7', []);
    await expect(readFile(join(dir, 'todo', 's7.todo.json'), 'utf8')).rejects.toThrow(); // 没有 todo 就没有文件

    await rec.writeTodos('s7', [{ content: '有事', status: 'pending' }]);
    expect(await readTodos(dir, 's7')).toHaveLength(1);

    await rec.writeTodos('s7', []);   // 清空 → 侧车随之消失，不留 `[]` 孤儿
    await expect(readFile(join(dir, 'todo', 's7.todo.json'), 'utf8')).rejects.toThrow();
    expect(await readTodos(dir, 's7')).toBeUndefined();
  });
});

describe('meta 事件对重放的影响', () => {
  it('replayHistory 忽略 meta（只按 run 追加、compact 替换）', () => {
    const records = [
      { type: 'meta' as const, kind: 'title' as const, sessionId: 's', title: 't', at: 'x', origin: 'default' as const },
      { type: 'run' as const, sessionId: 's', profileName: 'p', startedAt: 'x', endedAt: 'x',
        input: 'q', turns: 1, finishReason: 'stop', toolCallsCount: 0,
        messages: [msg('user', '一问'), msg('assistant', '一答')] },
      { type: 'meta' as const, kind: 'title' as const, sessionId: 's', title: 't2', at: 'y', origin: 'auto' as const },
    ];
    expect(replayHistory(records)).toHaveLength(2);
  });
});
