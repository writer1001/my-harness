import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MediaDownloadTool, spawnYtDlp, type YtDlpRunResult, type YtDlpRunner } from '../src/implementations/tools/download/media-download-tool.js';
import { readManifest } from '../src/implementations/tools/support/manifest.js';

const ctx = { sessionId: 'test' };
const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function toolWith(runResult: YtDlpRunResult | Error, captured?: string[][]): MediaDownloadTool {
  const runner: YtDlpRunner = async (_binary, args) => {
    captured?.push([...args]);
    if (runResult instanceof Error) {throw runResult;}
    return runResult;
  };
  return new MediaDownloadTool({
    root: '/fake-root',
    timeoutMs: 5_000,
    runner,
  });
}

const ok = (stdout: string): YtDlpRunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false, sizeExceeded: false });

describe('MediaDownloadTool（media-download）', () => {
  it('成功路径解析 --print 的最终文件路径', async () => {
    const captured: string[][] = [];
    const tool = toolWith(ok('/x\n/fake-root/output/media/video [abc123].mp4\n'), captured);
    const result = await tool.execute({ url: 'https://www.bilibili.com/video/BV1xx' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data).toContain('output/media/video [abc123].mp4');}
    const args = captured[0] ?? [];
    expect(args).toContain('--no-playlist');
    expect(args).toContain('--restrict-filenames');
    expect(args).toContain('--max-filesize');
    expect(args).toContain('512M');
  });

  it('audio_only 追加 -x/--audio-format，playlist 去掉 --no-playlist', async () => {
    const captured: string[][] = [];
    const tool = toolWith(ok('/fake-root/output/media/song [id].mp3'), captured);
    await tool.execute({ url: 'https://example.test/v/1', audio_only: true, allow_playlist: true, max_height: 480, max_mb: 50 }, ctx);
    const args = captured[0] ?? [];
    expect(args).toContain('-x');
    expect(args).toContain('--audio-format');
    expect(args).not.toContain('--no-playlist');
    expect(args).toContain('50M');
    expect(args).toContain('ba/b'); // audio_only 时画质过滤退化为音轨选择
  });

  it('多文件（playlist）汇总数量', async () => {
    const tool = toolWith(ok('/r/a.mp4\n/r/b.mp4'));
    const result = await tool.execute({ url: 'https://example.test/pl/1', allow_playlist: true }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data).toContain('已下载 2 个文件');}
  });

  it('非 0 退出码回喂 stderr 尾部', async () => {
    const tool = toolWith({ exitCode: 1, stdout: '', stderr: 'ERROR: [generic] not extractable', timedOut: false, sizeExceeded: false });
    const result = await tool.execute({ url: 'https://example.test/x' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('not extractable');}
  });

  it('超时报告终止', async () => {
    const tool = toolWith({ exitCode: null, stdout: '', stderr: '', timedOut: true, sizeExceeded: false });
    const result = await tool.execute({ url: 'https://example.test/x' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('超时');}
  });

  it('二进制缺失给出安装指引', async () => {
    const tool = toolWith(Object.assign(new Error('spawn yt-dlp ENOENT'), {}));
    const result = await tool.execute({ url: 'https://example.test/x' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('未找到 yt-dlp');}
  });

  it('SSRF/协议/坏 URL 在执行前拒绝', async () => {
    const captured: string[][] = [];
    const tool = toolWith(ok('x'), captured);
    await expect(tool.execute({ url: 'http://127.0.0.1/x' }, ctx)).resolves.toMatchObject({ ok: false });
    await expect(tool.execute({ url: 'ftp://example.test/x' }, ctx)).resolves.toMatchObject({ ok: false });
    await expect(tool.execute({ url: 'not-a-url' }, ctx)).resolves.toMatchObject({ ok: false });
    expect(captured).toHaveLength(0);
  });

  it('工具把 max_mb 换算成看门狗 guard 传给 runner', async () => {
    let guardSeen: { dir: string; maxBytes: number } | undefined;
    const tool = new MediaDownloadTool({
      root: '/fake-root',
      runner: async (_b, _a, _t, guard) => { guardSeen = guard; return ok('/fake-root/output/media/a.mp4'); },
    });
    await tool.execute({ url: 'https://example.test/v', max_mb: 30 }, ctx);
    expect(guardSeen?.maxBytes).toBe(30 * 1024 * 1024);
    expect(guardSeen?.dir).toContain('output/video'); // 非音轨→视频目录归位
  });

  it('audio_only 走 audio 目录；job 聚到作业目录', async () => {
    const guardDirs: string[] = [];
    const tool = new MediaDownloadTool({
      root: '/fake-root',
      runner: async (_b, _a, _t, guard) => { guardDirs.push(guard?.dir ?? ''); return ok('/x'); },
    });
    await tool.execute({ url: 'https://example.test/v', audio_only: true }, ctx);
    await tool.execute({ url: 'https://example.test/v', job: 'S01' }, ctx);
    expect(guardDirs[0]).toBe('/fake-root/output/audio');
    expect(guardDirs[1]).toBe('/fake-root/output/jobs/s01/video');
  });

  it('下载成品逐条写入产出清单', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-manifest-'));
    created.push(root);
    const file = join(root, 'output', 'video', 'v1.mp4');
    await mkdir(join(root, 'output', 'video'), { recursive: true });
    await writeFile(file, '0123456789');

    const tool = new MediaDownloadTool({ root, runner: async () => ok(file) });
    const result = await tool.execute({ url: 'https://example.test/watch?v=1' }, ctx);
    expect(result.ok).toBe(true);
    const entries = await readManifest(root);
    expect(entries[0]).toMatchObject({
      via: 'media-download', kind: 'video', bytes: 10, url: 'https://example.test/watch?v=1',
    });
  });

  it('看门狗触发时回喂超限错误', async () => {
    const tool = new MediaDownloadTool({
      root: '/fake-root',
      runner: async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: false, sizeExceeded: true }),
    });
    const result = await tool.execute({ url: 'https://example.test/hls', max_mb: 50 }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('超上限 50MB');}
  });
});

describe('spawnYtDlp 体积看门狗（真实进程）', () => {
  it('落盘增量超阈 → 强杀并清 .part 半成品', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myharness-guard-'));
    created.push(dir);
    // 假二进制：写 900KB .part 后挂住不退出（exec 让 sleep 继承同一 pid，kill 可达）。
    const run = await spawnYtDlp(
      'sh',
      ['-c', `head -c 900000 /dev/zero > '${join(dir, 'big.mp4.part')}'; exec sleep 60`],
      60_000,
      { dir, maxBytes: 100_000 },
      150,
    );
    expect(run.sizeExceeded).toBe(true);
    await expect(stat(join(dir, 'big.mp4.part'))).rejects.toThrow(); // 半成品已清
  }, 15_000);

  it('存量旧文件计入基线，不误杀小下载', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myharness-guard-'));
    created.push(dir);
    await writeFile(join(dir, 'old-existing.dat'), Buffer.alloc(500_000)); // 500KB 旧文件 > 100KB 限额
    // 新进程只写 10KB 成品（非 .part），增量未超阈 → 正常退出、成品不被误删。
    const out = join(dir, 'new.mp4');
    const run = await spawnYtDlp(
      'sh',
      ['-c', `head -c 10000 /dev/zero > '${out}'; exit 0`],
      60_000,
      { dir, maxBytes: 100_000 },
      150,
    );
    expect(run.sizeExceeded).toBe(false);
    expect(run.exitCode).toBe(0);
    expect((await stat(out)).size).toBe(10_000);
  }, 15_000);
});

