import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { latestTitle, latestStatus, latestProfileChange, readTraceFile } from '../../src/trace/reader.js';
import type { TraceRecord, TraceRunRecord } from '../../src/trace/recorder.js';

const created: string[] = [];

async function writeTrace(content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-trace-'));
  created.push(dir);
  const path = join(dir, 's.jsonl');
  await writeFile(path, content, 'utf8');
  return path;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const runLine = (extra: Record<string, unknown> = {}): string => JSON.stringify({
  type: 'run', sessionId: 's1', profileName: 'spider', startedAt: '2024-01-01',
  endedAt: '2024-01-01', input: 'hi', turns: 1, finishReason: 'stop',
  toolCallsCount: 2, messages: [], ...extra,
});

describe('readTraceFile（无向后兼容：type 判别收窄，坏行/异形行跳过）', () => {
  it('meta / run / compact 三类各自解析', async () => {
    const path = await writeTrace([
      JSON.stringify({ type: 'meta', kind: 'title', sessionId: 's1', title: 'session_1', at: 'x', origin: 'default' }),
      runLine(),
      JSON.stringify({ type: 'compact', summary: '摘要', startMessageId: 'm3', summaryMessageId: 's1' }),
    ].map((l) => `${l}\n`).join(''));

    const records = await readTraceFile(path);
    expect(records.map((r) => r.type)).toEqual(['meta', 'run', 'compact']);
  });

  it('无 type 的旧格式行直接丢弃（v1/v2 兼容已移除）', async () => {
    const path = await writeTrace(JSON.stringify({ version: 2, sessionId: 's2', messages: [] }) + '\n');
    expect(await readTraceFile(path)).toHaveLength(0);
  });

  it('无 kind 的 meta 直接丢弃：kind 是必填判别字段，不回填', async () => {
    const path = await writeTrace(JSON.stringify({ type: 'meta', sessionId: 's1', title: '旧标题', at: 'x', origin: 'manual' }) + '\n');
    expect(await readTraceFile(path)).toHaveLength(0);
  });

  it('compact 缺 startMessageId 或 summaryMessageId 判 invalid 丢弃：两个身份事实都必填', async () => {
    const path = await writeTrace([
      JSON.stringify({ type: 'compact', summary: '摘要', keepRecent: 3 }),
      JSON.stringify({ type: 'compact', summary: '摘要', startMessageId: 'm3' }),
      JSON.stringify({ type: 'compact', summary: '摘要', summaryMessageId: 's1' }),
      JSON.stringify({ type: 'compact', summary: '摘要', startMessageId: 'm3', summaryMessageId: 's1' }),
    ].map((l) => `${l}\n`).join(''));
    const records = await readTraceFile(path);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ type: 'compact', startMessageId: 'm3', summaryMessageId: 's1' });
  });

  it('status 与 profile-change 两种 meta 按各自字段校验', async () => {
    const path = await writeTrace([
      JSON.stringify({ type: 'meta', kind: 'status', sessionId: 's1', status: 'archived', at: 'x' }),
      JSON.stringify({ type: 'meta', kind: 'profile-change', sessionId: 's1', profile: 'spider', at: 'y' }),
      // 缺必填字段的 status/profile-change 是异形行，跳过而不是放行。
      JSON.stringify({ type: 'meta', kind: 'status', sessionId: 's1', at: 'z' }),
      JSON.stringify({ type: 'meta', kind: 'profile-change', sessionId: 's1', at: 'w' }),
    ].map((l) => `${l}\n`).join(''));
    const records = await readTraceFile(path);
    expect(records).toHaveLength(2);
    expect(latestStatus(records)).toBe('archived');
    expect(latestProfileChange(records)).toBe('spider');
  });

  it('半行坏 JSON 跳过，有效行保留', async () => {
    const path = await writeTrace(`{"type":"run","sessio\n${runLine()}\n`);
    const records = await readTraceFile(path);
    expect(records).toHaveLength(1);
    const first = records[0];
    if (first?.type !== 'run') {throw new Error('期望 run 记录');}
    expect(first.profileName).toBe('spider');
    expect(first.toolCallsCount).toBe(2);
  });

  it('latestTitle 取最后一条 meta（default→auto→manual 覆盖链）', async () => {
    const records: TraceRecord[] = [
      { type: 'meta', kind: 'title', sessionId: 's', title: 'session_1', at: 'x', origin: 'default' },
      { type: 'meta', kind: 'title', sessionId: 's', title: 'AI名', at: 'y', origin: 'auto' },
      { type: 'meta', kind: 'title', sessionId: 's', title: '手改名', at: 'z', origin: 'manual' },
    ];
    expect(latestTitle(records)).toBe('手改名');
    expect(latestTitle([])).toBeUndefined();
  });
});
