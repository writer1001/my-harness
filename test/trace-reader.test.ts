import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readTraceFile } from '../src/trace/reader.js';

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

describe('readTraceFile', () => {
  it('读 v1 记录时补默认字段', async () => {
    const path = await writeTrace(JSON.stringify({
      version: 1, sessionId: 's1', startedAt: '2024-01-01', endedAt: '2024-01-01',
      input: 'hi', turns: 1, finishReason: 'stop', messages: [],
    }) + '\n');

    const records = await readTraceFile(path);
    const first = records[0];
    // 联合类型先收窄再访问分支字段（与 src 同纪律）。
    if (first?.type !== 'run') {throw new Error('期望 run 记录');}
    expect(first.profileName).toBe('');
    expect(first.toolCallsCount).toBe(0);
  });

  it('读 v2 记录原样返回', async () => {
    const path = await writeTrace(JSON.stringify({
      version: 2, sessionId: 's2', profileName: 'spider', startedAt: '2024-01-01',
      endedAt: '2024-01-01', input: 'hi', turns: 1, finishReason: 'stop',
      toolCallsCount: 2, messages: [],
    }) + '\n');

    const records = await readTraceFile(path);
    const first = records[0];
    if (first?.type !== 'run') {throw new Error('期望 run 记录');}
    expect(first.profileName).toBe('spider');
    expect(first.toolCallsCount).toBe(2);
  });
});
