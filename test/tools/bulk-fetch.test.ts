import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BulkFetchTool } from '../../src/implementations/tools/download/bulk-fetch-tool.js';
import { readManifest } from '../../src/implementations/tools/support/manifest.js';

const ctx = { sessionId: 'test' };
const created: string[] = [];

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-bulk-'));
  created.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** 按 URL 路由的 stub fetch：img 成功、html 失败、dup 成功。 */
const RESPONSES: Record<string, { body: string; type: string }> = {
  'http://x.test/a.png': { body: 'PNGDATA', type: 'image/png' },
  'http://x.test/b.png': { body: 'PNG2', type: 'image/png' },
  'http://x.test/page': { body: '<html></html>', type: 'text/html' },
};

function makeTool(root: string, calls?: string[]): BulkFetchTool {
  return new BulkFetchTool({ robotsDefault: 'respect', viaProxy: false,
    root,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls?.push(url);
      // bulk-fetch 内部 file-download 只下载；robots 探测请求直接 404。
      if (url.endsWith('/robots.txt')) {return new Response('', { status: 404 });}
      const hit = RESPONSES[url];
      if (hit === undefined) {return new Response('nope', { status: 404 });}
      return new Response(hit.body, { status: 200, headers: { 'content-type': hit.type } });
    }) as typeof fetch,
  });
}

describe('BulkFetchTool（bulk-fetch）', () => {
  it('读清单逐条下载：注释/空行跳过，汇总报告 + 记账', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'urls.txt'), [
      '# 资源清单',
      '',
      'http://x.test/a.png',
      'http://x.test/b.png',
      'http://x.test/page',   // HTML → 应失败并计入报告
      'not-a-url',            // 非 http → 直接不算条目
    ].join('\n'), 'utf8');

    const calls: string[] = [];
    const result = await makeTool(root, calls).execute(
      { list_file: 'urls.txt', job: 'Classroom' }, ctx,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {return;}
    expect(result.data).toContain('共 3 条');
    expect(result.data).toContain('✓ 新下载 2');
    expect(result.data).toContain('✗ 失败 1');
    expect(result.data).toContain('http://x.test/page');

    const entries = await readManifest(root);
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.job === 'classroom')).toBe(true);
    expect(await readFile(join(root, 'output/jobs/classroom/images/a.png'), 'utf8')).toBe('PNGDATA');
  });

  it('重跑同清单：全部复用，零新请求', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'urls.txt'), 'http://x.test/a.png\n', 'utf8');
    await makeTool(root).execute({ list_file: 'urls.txt', job: 'j1' }, ctx);

    const calls: string[] = [];
    const second = await makeTool(root, calls).execute({ list_file: 'urls.txt', job: 'j1' }, ctx);
    expect(second.ok).toBe(true);
    if (second.ok) {expect(second.data).toContain('复用已有 1');}
    expect(calls.filter((u) => !u.endsWith('/robots.txt'))).toHaveLength(0);
  });

  it('max_items 截断并在报告里提示剩余', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'urls.txt'),
      Object.keys(RESPONSES).map((u) => (u.endsWith('.png') ? u : u)).join('\n'), 'utf8');
    const result = await makeTool(root).execute(
      { list_file: 'urls.txt', job: 'j2', max_items: 1 }, ctx,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data).toContain('剩余 2 条未处理');}
  });

  it('清单不存在 / 无有效 URL → 明确报错', async () => {
    const root = await tempRoot();
    const tool = makeTool(root);
    expect((await tool.execute({ list_file: 'nope.txt', job: 'j' }, ctx)).ok).toBe(false);
    await writeFile(join(root, 'empty.txt'), '# 只有注释\n', 'utf8');
    expect((await tool.execute({ list_file: 'empty.txt', job: 'j' }, ctx)).ok).toBe(false);
  });

  it('时间预算耗尽截停并报告剩余（D2 回归）', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'urls.txt'),
      'http://x.test/a.png\nhttp://x.test/b.png\n', 'utf8');
    // 预算为负 = 开局即过期 → 0 条处理，全部计入剩余（选项为内部配置，不对外）。
    const tool = new BulkFetchTool({ robotsDefault: 'respect', viaProxy: false,
      root, budgetMs: -1,
      fetchImpl: (async () => new Response('x', { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch,
    });
    const result = await tool.execute({ list_file: 'urls.txt', job: 'j' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('时间预算耗尽');
      expect(result.data).toContain('本次处理 0 条');
      expect(result.data).toContain('剩余 2 条未处理');
    }
  });

  it('汇总行的新下载条目保留 file-download 完整回报文本（A2 回归）', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'urls.txt'), 'http://x.test/a.png\n', 'utf8');
    const result = await makeTool(root).execute({ list_file: 'urls.txt', job: 'fmt' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // 整行形如 "已下载 7 B（image/png）→ output/..."：体量用统一 formatBytes 口径，不以断头文本开头。
      expect(result.data).toMatch(/已下载 [\d.]+ (?:[KMG]B|B)（image\/png）→ output\/jobs\/fmt\/images\/a\.png/);
    }
  });

  it('越界清单路径被拒', async () => {
    const root = await tempRoot();
    const result = await makeTool(root).execute({ list_file: '../etc.txt', job: 'j' }, ctx);
    expect(result.ok).toBe(false);
  });
});
