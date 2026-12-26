/**
 * bench-mirror.test.ts —— 本地留痕的纪律：并行不撞名、半途失败不进索引、交付物按上限复制
 *
 * 复盘材料是评测线唯一能回答"那次跑的到底是什么"的东西（Runner 会删掉临时目录），
 * 所以索引的正确性比镜像本身更重要：进了索引的目录必须完整可读。
 */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mirrorRun, type RunSummary } from '../../src/bench/mirror.js';
import { benchScopedConfig, platformHost } from '../../src/bench/run-bench.js';
import { loadConfig } from '../../src/config/loader.js';
import { ResponseCache } from '../../src/implementations/cache/index.js';

const dirs: string[] = [];
async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-mirror-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const summary: RunSummary = {
  startedAt: '2026-12-11T14:14:00.000Z', durationMs: 1234, host: 'bench.test', model: 'm-vision',
  vision: true, prompt: '求 19 与 23 的和，写入 answer.txt。', finishReason: 'cancelled',
  turns: 3, toolCalls: 2, outputCount: 1, omittedOutputs: 0, retriedWithoutImages: false,
};

describe('mirrorRun', () => {
  it('并发镜像各占一目录，索引每成功一题追加一行，交付物与题面一起留下', async () => {
    const root = await temp();
    const workdir = await temp();
    await writeFile(join(workdir, 'answer.txt'), '42\n', 'utf8');
    await mkdir(join(workdir, 'reports'), { recursive: true });
    await writeFile(join(workdir, 'reports', 'summary.md'), '# 汇总\n', 'utf8');
    const usage = { promptTokens: 10, completionTokens: 2, totalTokens: 12 };
    const block = '<hb_result>\n{}\n</hb_result>\n';

    const results = await Promise.all([
      mirrorRun({ root, dir: 'bench-runs', workdir, trace: '{"seq":0}\n', block, artifacts: ['answer.txt', 'reports/summary.md'], summary }),
      mirrorRun({ root, dir: 'bench-runs', workdir, trace: '{"seq":0}\n', block, artifacts: ['answer.txt'], summary: { ...summary, usage } }),
    ]);
    expect(new Set(results.map((r) => r.id)).size).toBe(2);
    expect(results[0]).toMatchObject({ copied: 2, skipped: 0 });

    const base = join(root, 'bench-runs');
    const rows = (await readFile(join(base, 'index.jsonl'), 'utf8')).trimEnd().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r['usage'])).toEqual(expect.arrayContaining([undefined, usage]));
    expect(rows[0]?.['prompt']).toContain('answer.txt');
    // index.jsonl 的追加顺序是完成顺序而非调用顺序，按 id 认行才靠得住。
    const row0 = rows.find((r) => r['id'] === results[0]?.id);
    expect(row0?.['artifactsCopied']).toBe(2);
    expect(row0?.['artifactsSkipped']).toBe(0);

    const first = results[0]?.id;
    expect(typeof first).toBe('string');
    const dir = join(base, String(first));
    expect(await readFile(join(dir, 'hb-trace.jsonl'), 'utf8')).toBe('{"seq":0}\n');
    expect(await readFile(join(dir, 'hb-result.txt'), 'utf8')).toBe(block);
    expect(await readFile(join(dir, 'prompt.txt'), 'utf8')).toContain('求 19 与 23 的和');
    expect(await readFile(join(dir, 'artifacts', 'answer.txt'), 'utf8')).toBe('42\n');
    expect((await readdir(join(dir, 'artifacts'))).sort()).toEqual(['answer.txt', 'reports']);
  });

  it('并发 20 题的索引不产生半行、不撞名（把"可能有竞态"变成证据）', async () => {
    const root = await temp();
    const workdir = await temp();
    await writeFile(join(workdir, 'answer.txt'), '42\n', 'utf8');
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => mirrorRun({
      root, dir: 'bench-runs', workdir, trace: `{"seq":0,"i":${i}}\n`, block: `b${i}\n`,
      artifacts: ['answer.txt'], summary: { ...summary, startedAt: `2026-12-11T22:0${i % 6}:00.000Z` },
    })));
    expect(new Set(results.map((r) => r.id)).size).toBe(20);
    const raw = await readFile(join(root, 'bench-runs', 'index.jsonl'), 'utf8');
    // appendFile 是一次 write()：O_APPEND 的偏移推进与写入在内核里是原子的，短行不会互相穿插。
    // 这条断言钉的是"确实没穿插"：行数、每行可解析、id 集合三样都得对得上。
    const lines = raw.split('\n');
    expect(lines.at(-1)).toBe('');                    // 末尾恰好一个换行
    const rows = lines.slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toHaveLength(20);
    expect(new Set(rows.map((r) => r['id']))).toEqual(new Set(results.map((r) => r.id)));
    expect((await readdir(join(root, 'bench-runs'))).length).toBe(21); // 20 个题目目录 + index.jsonl
  }, 20_000);

  it('越限或读不到的交付物只计数不搬内容，目录本身仍算成功', async () => {
    const root = await temp();
    const workdir = await temp();
    await writeFile(join(workdir, 'small.bin'), Buffer.alloc(1024));
    const row = await mirrorRun({
      root, dir: 'bench-runs', workdir, trace: '{}\n', block: 'b\n',
      artifacts: ['small.bin', 'missing.bin'], summary,
    });
    expect(row).toMatchObject({ copied: 1, skipped: 1 });
    const entries = await readdir(join(root, 'bench-runs', row.id, 'artifacts'));
    expect(entries).toEqual(['small.bin']);
  });

  it('目录名越界一律拒绝：持久镜像不得成为写到项目外的通道', async () => {
    const root = await temp();
    for (const bad of ['../escape', 'a/b', '.hidden', '..']) {
      await expect(mirrorRun({ root, dir: bad, workdir: root, trace: '{}\n', block: 'b\n', artifacts: [], summary }))
        .rejects.toThrow();
    }
    expect(await readdir(root)).toEqual([]);
  });
});

describe('评测落点与平台地址', () => {
  it('内部 trace 钉题内目录，响应缓存沿用配置目录且只读', async () => {
    const original = await loadConfig('config.example.json');
    const scoped = benchScopedConfig(original, '/tmp/question-7');
    expect(scoped.traceDir).toBe('/tmp/question-7/traces');
    expect(scoped.cache.dir).toBe(original.cache.dir); // 跨题复用只发生在此前已存在的条目上
    expect(scoped.cache.readOnly).toBe(true);
    expect(scoped.traceAutoTitle).toBe(false);
  });

  it('只读缓存能命中已有条目，但一次写与刷新都不落地', async () => {
    const dir = await temp();
    const cache = { enabled: true, ttlMs: 60_000, maxEntries: 10, maxBytes: 1_000_000, dir };
    const writer = new ResponseCache(cache);
    const key = ResponseCache.key('test', ['hit']);
    await writer.set(key, 'test', 'original');
    await writer.settle();
    const before = await readFile(join(dir, `${key}.json`), 'utf8');

    const reader = new ResponseCache({ ...cache, readOnly: true });
    expect(await reader.get(key)).toBe('original');
    await reader.set(key, 'test', 'changed');
    await reader.touch(key);
    expect(await readFile(join(dir, `${key}.json`), 'utf8')).toBe(before);
    expect(await readdir(dir)).toEqual([`${key}.json`]); // 没有新条目产生
  });

  it('平台地址：查询串保留，内嵌凭据与片段拒绝', () => {
    expect(platformHost('https://bench.test/model/v1?api-version=2026-12')).toBe('bench.test');
    expect(() => platformHost('https://u:p@bench.test/v1')).toThrow('凭据');
    expect(() => platformHost('https://bench.test/v1#frag')).toThrow('片段');
    expect(() => platformHost('socks5://127.0.0.1:7897')).toThrow('HTTP(S)');
    expect(() => platformHost('not a url')).toThrow('合法 URL');
  });
});
