import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { mirrorRun, type RunSummary } from '../src/bench/mirror.js';
import { benchScopedConfig } from '../src/bench/run-bench.js';
import { loadConfig } from '../src/config/loader.js';
import { ResponseCache } from '../src/implementations/cache/index.js';

it('镜像保留原文；并行题目各占一目录，索引各记一行，缺 usage 不补零', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-mirror-'));
  const trace = '{"seq":0}\n';
  const block = '<hb_result>\n{}\n</hb_result>\n';
  const summary: RunSummary = { startedAt: '2026-12-10T12:02:00.000Z', durationMs: 42, host: 'bench.test', model: 'm',
    finishReason: 'cancelled', turns: 1, toolCalls: 0, outputCount: 0, omittedOutputs: 0 };
  const usage = { promptTokens: 10, completionTokens: 2, totalTokens: 12 };
  try {
    const base = join(root, 'bench-runs');
    await Promise.all([mirrorRun(root, 'bench-runs', trace, block, summary),
      mirrorRun(root, 'bench-runs', trace, block, { ...summary, usage })]);
    const rows = (await readFile(join(base, 'index.jsonl'), 'utf8')).trimEnd().split('\n')
      .map((line) => JSON.parse(line) as RunSummary & { id: string });
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    expect(rows.map((r) => r.usage)).toEqual(expect.arrayContaining([undefined, usage]));
    for (const { id } of rows) {
      expect(await readFile(join(base, id, 'hb-result.txt'), 'utf8')).toBe(block);
      expect(await readFile(join(base, id, 'hb-trace.jsonl'), 'utf8')).toBe(trace);
    }
    await expect(mirrorRun(root, '../invalid', trace, block, summary)).rejects.toThrow('invalid');
  } finally {await rm(root, { recursive: true, force: true });}
});

it('评测沿用共享缓存且只读，轨迹仍在题内', async () => {
  const workdir = await mkdtemp(join(tmpdir(), 'bench-cache-'));
  try {
    const original = await loadConfig('config.example.json');
    const cache = { ...original.cache, dir: join(workdir, 'shared') };
    const key = ResponseCache.key('test', ['hit']);
    const writer = new ResponseCache(cache);
    await writer.set(key, 'test', 'original');
    await writer.settle();
    const scoped = benchScopedConfig({ ...original, cache }, join(workdir, 'question'));
    expect(scoped.traceDir).toBe(join(workdir, 'question', 'traces'));
    expect(scoped.cache.dir).toBe(cache.dir);
    const reader = new ResponseCache(scoped.cache);
    expect(await reader.get(key)).toBe('original');
    const file = join(cache.dir, `${key}.json`);
    const before = await readFile(file, 'utf8');
    await reader.set(key, 'test', 'changed');
    await reader.touch(key);
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(await readdir(cache.dir)).toEqual([`${key}.json`]);
  } finally {await rm(workdir, { recursive: true, force: true });}
});
