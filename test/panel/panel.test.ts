import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startPanel } from '../../src/panel/server.js';
import { TraceRecorder } from '../../src/trace/recorder.js';
import { readTraceFile } from '../../src/trace/reader.js';
import { appendManifest } from '../../src/implementations/tools/support/manifest.js';
import { ResponseCache } from '../../src/implementations/cache/response-cache.js';
import { createMessage } from '../../src/implementations/session/index.js';
import { ScriptedLLMProvider, buildAssistantMessage } from '../../src/implementations/llm/index.js';
import { governancePreview } from '../../src/panel/api.js';
import type { PanelContext } from '../../src/panel/api.js';
import type { PanelHandle } from '../../src/panel/server.js';

const created: string[] = [];
const handles: PanelHandle[] = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/**
 * 原生请求（拿得到状态码即可）：fetch 不便伪造 Host，而 DNS 重绑场景必须伪造才能测到。
 */
function raw(port: number, method: string, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      res.resume();
      res.on('end', () => {resolve(res.statusCode ?? 0);});
    });
    req.on('error', reject);
    req.end();
  });
}

async function fixture(): Promise<{ ctx: PanelContext; base: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'myharness-panel-'));
  created.push(root);
  const traceDir = join(root, 'traces');
  const cacheDir = join(root, '.cache', 'web');
  const cacheCfg = { enabled: true, ttlMs: 60_000, maxEntries: 20, maxBytes: 1_000_000, dir: cacheDir };
  // 装配素材：面板内 run 需要 config + profiles 目录 + 脚本 provider（零网络）。
  await mkdir(join(root, 'profiles'), { recursive: true });
  await writeFile(join(root, 'profiles', 'spider.json'), '{ "systemPrompt": "s", "tools": [] }\n', 'utf8');
  // 设置界面读写目标：带注释/密钥的 JSONC（验证局部回写不破注释、页面不透密钥）。
  const configPath = join(root, 'config.json');
  await writeFile(configPath,
    '{\n  // 密钥行注释必须原样保留\n  "llmProviders": [{ "type": "deepseek", "baseUrl": "https://x.test", "model": "m", "apiKey": "sk-TESTKEY-1234", "supportsVision": true }],\n  "defaults": { "maxTurns": 2, "temperature": 0, "topP": 1, "maxTokens": 64, "toolFreshTurns": 1 },\n  "profile": "spider",\n  "traceDir": "traces",\n  "cache": { "enabled": true, "ttlHours": 6, "maxEntries": 20, "maxMb": 5, "dir": ".cache/web" }\n}\n', 'utf8');
  const ctx: PanelContext = {
    traceDir,
    root,
    cache: cacheCfg,
    config: {
      llmProviders: [{ type: 'openai-chat', baseUrl: 'https://x.test', model: 'm', apiKey: '', supportsVision: false, supportsTools: true, cacheControl: false }],
      defaults: { maxTurns: 2, temperature: 0, topP: 1, maxTokens: 64, toolFreshTurns: 1, toolTimeoutMs: 600_000, maxParallelTools: 8 },
      profile: 'spider', searchKeys: { tavily: 'k' }, searchOrder: ['serper', 'tavily', 'duckduckgo'], traceDir,
      crawlRobots: 'ignore', crawlSession: true, traceAutoTitle: false, pluginDirs: [],
      memoryDir: 'memory', memoryIndexMaxChars: 3000, cache: cacheCfg, agentsMdEnabled: false, agentsMdMaxChars: 2000,
      webFetchQuota: 0, webSearchQuota: 0,
      bench: { platformLimitMs: 600_000, toolResultReserveMs: 12_000, profile: 'bench', budgetMs: 500_000, toolCapMs: 120_000, maxWebFetchCalls: 6, maxWebSearchCalls: 12, providerIndex: 0, finalizeReserveMs: 30_000, persist: false, persistDir: 'bench-runs' },
    },
    configPath,
    presetDir: join(root, 'profiles'),
    llm: new ScriptedLLMProvider('t', [buildAssistantMessage('面板回答')]),
  };

  // 会话 one：带大工具结果 + 折叠水位 + compact；会话 two：纯问答。
  const rec = new TraceRecorder({ outputDir: traceDir });
  const big = 'B'.repeat(5_000);
  await rec.appendTitle('one', 'session_1', 'default');
  await rec.recordRun({
    type: 'run', sessionId: 'one', profileName: 'spider',
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:00.000Z',
    input: '抓取测试页', turns: 2, finishReason: 'stop', toolCallsCount: 1,
    folded: ['c1'],
    usage: { promptTokens: 100, completionTokens: 5, totalTokens: 105 },
    messages: [
      createMessage({ role: 'user', content: '抓取测试页' }),
      createMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'web-fetch', arguments: { url: 'http://x.test/page' } }] }),
      createMessage({ role: 'tool', content: [{ type: 'tool_result', toolCallId: 'c1', content: big, isError: false }], toolCallId: 'c1' }),
      createMessage({ role: 'assistant', content: '## 结论\n完成' }),
    ],
  });
  await rec.recordCompaction('one', '早前摘要', 'anchor-1', 'summary-1');
  await rec.appendTitle('two', '另一个会话', 'auto');
  await rec.recordRun({
    type: 'run', sessionId: 'two', profileName: 'spider',
    startedAt: '2026-01-02T00:00:00.000Z', endedAt: '2026-01-02T00:00:10.000Z',
    input: '简单问答', turns: 1, finishReason: 'max_turns', toolCallsCount: 0,
    messages: [
      createMessage({ role: 'user', content: '简单问答' }),
      createMessage({ role: 'assistant', content: '答' }),
    ],
  });
  await rec.writeTodos('one', [{ content: '核对产物', status: 'in_progress' }]);

  // 产物：在册在盘两条（零散 + job）+ 一条在册不在盘（**产物页不得展示**）。
  const { mkdir: mk } = await import('node:fs/promises');
  await mk(join(root, 'output', 'text'), { recursive: true });
  await writeFile(join(root, 'output', 'text', 'note.md'), '# 笔记\n正文**粗**', 'utf8');
  await mk(join(root, 'output', 'jobs', 'j1', 'images'), { recursive: true });
  await writeFile(join(root, 'output', 'jobs', 'j1', 'images', 'real.png'), 'PNG', 'utf8');
  await appendManifest(root, { at: '2026-01-01T00:00:00.000Z', via: 'file-write', url: 'write://output/text/note.md', path: 'output/text/note.md', bytes: 12, kind: 'text', session: 'one' });
  await appendManifest(root, { at: '2026-01-01T00:00:00.000Z', via: 'file-download', url: 'http://x.test/real.png', path: 'output/jobs/j1/images/real.png', bytes: 3, kind: 'images', job: 'j1', session: 'two' });
  await appendManifest(root, { at: '2026-01-01T00:00:00.000Z', via: 'file-download', url: 'http://x.test/gone.png', path: 'output/images/gone.png', bytes: 99, kind: 'images', job: 'j1' });

  // 缓存条目。
  const cache = new ResponseCache(ctx.cache);
  await cache.set(ResponseCache.key('web-fetch', ['http://x.test/c', '']), 'http://x.test/c', '缓存正文ABC');

  const handle = await startPanel(ctx, 0);
  handles.push(handle);
  return { ctx, base: `http://127.0.0.1:${handle.port}`, root };
}

describe('panel 路由', () => {
  it('列表页含标题与状态；搜索命中/落空', async () => {
    const { base } = await fixture();
    const all = await (await fetch(`${base}/`)).text();
    expect(all).toContain('另一个会话');
    expect(all).toContain('session_1');
    expect(all).toContain('s-max_turns');
    const hit = await (await fetch(`${base}/?q=%E7%AE%80%E5%8D%95`)).text(); // 简单
    expect(hit).toContain('另一个会话');
    expect(hit).not.toContain('session_1');
    const miss = await (await fetch(`${base}/?q=zzz%E6%97%A0`)).text();
    expect(miss).toContain('没有匹配的会话');
  });

  it('时间线骨架：锚点、药丸懒加载占位、折叠徽标、compact 分隔、markdown 已渲染', async () => {
    const { base } = await fixture();
    const html = await (await fetch(`${base}/s/one`)).text();
    expect(html).toContain('id="q0"');                              // 圆点锚点
    expect(html).toContain('data-head="/api/s/one/m/2?head=2048"'); // 大结果槽位
    expect(html).toContain('窗口中已折叠');
    expect(html).toContain('早前摘要');
    expect(html).toContain('<h2');                                   // assistant markdown 服务端渲染
    expect(html).not.toContain('BBBB');                               // 正文不进骨架（懒加载）
    expect((await fetch(`${base}/s/nope`)).status).toBe(404);
  });

  it('懒加载片段：head 截断标注总量，无参取全文；越界下标 404', async () => {
    const { base } = await fixture();
    const head = await (await fetch(`${base}/api/s/one/m/2?head=100`)).json();
    expect(head).toMatchObject({ total: 5_000, truncated: true, role: 'tool' });
    expect(head.text).toHaveLength(100);
    const full = await (await fetch(`${base}/api/s/one/m/2`)).json();
    expect(full.text).toHaveLength(5_000);
    expect(full.truncated).toBe(false);
    expect((await fetch(`${base}/api/s/one/m/99`)).status).toBe(404);
  });

  it('rename/remove 与 CLI 等价：meta 追加、标题变化、删除连侧车', async () => {
    const { base, ctx } = await fixture();
    const ok = await fetch(`${base}/api/s/two/rename`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '  新名字  ' }),
    });
    expect(ok.status).toBe(200);
    const records = await readTraceFile(join(ctx.traceDir, 'two.jsonl'));
    const metas = records.filter((r) => r.type === 'meta');
    expect(metas.at(-1)).toMatchObject({ title: '新名字', origin: 'manual' });

    const bad = await fetch(`${base}/api/s/two/rename`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '   ' }),
    });
    expect(bad.status).toBe(400);

    const del = await fetch(`${base}/api/s/two/remove`, { method: 'POST' });
    expect(del.status).toBe(200);
    await expect(readFile(join(ctx.traceDir, 'two.jsonl'), 'utf8')).rejects.toThrow();
    expect((await fetch(`${base}/api/s/two/remove`, { method: 'POST' })).status).toBe(404);
  });

  it('文件路由：白名单外 403、越界 403、不存在 404、全量与 Range 206', async () => {
    const { base } = await fixture();
    expect((await fetch(`${base}/api/file?p=config.json`)).status).toBe(403);   // 顶层不在白名单
    expect((await fetch(`${base}/api/file?p=../secrets`)).status).toBe(403);    // 越出根
    expect((await fetch(`${base}/api/file?p=../config.json`)).status).toBe(403);    // 越出根
    expect((await fetch(`${base}/api/file?p=src/panel/api.ts`)).status).toBe(403);   // 顶层不在白名单
    expect((await fetch(`${base}/api/file?p=output/text/nope.md`)).status).toBe(404);

    const full = await fetch(`${base}/api/file?p=output/text/note.md`);
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(await full.text()).toContain('正文**粗**');

    // 取头部纯 ASCII 字节区间断言（UTF-8 多字节切一半时 text() 会产生替换字符，长度不等于字节数）。
    const part = await fetch(`${base}/api/file?p=output/text/note.md`, { headers: { range: 'bytes=0-1' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toMatch(/^bytes 0-1\/\d+$/);
    expect(await part.text()).toBe('# ');

    const suffix = await fetch(`${base}/api/file?p=output/text/note.md`, { headers: { range: 'bytes=-3' } });
    expect(suffix.status).toBe(206);
    const oob = await fetch(`${base}/api/file?p=output/text/note.md`, { headers: { range: 'bytes=999999-' } });
    expect(oob.status).toBe(416);
  });

  it('会话定位只认 id：编码穿越既读不到也删不掉 traceDir 之外的文件', async () => {
    const { base, root } = await fixture();
    // traceDir 外放一份可辨识的 .jsonl。旧写法把它当"会话 id"直接交给 resolveTracePath：
    // 路径段里的 %2e%2e%2f 解码成 `../` 后就落到这里，等于面板多出一条任意 .jsonl 读通道。
    await writeFile(join(root, 'secret.jsonl'),
      JSON.stringify({ type: 'meta', sessionId: 'secret', title: '越界可读', origin: 'default' }) + '\n', 'utf8');
    for (const id of ['..%2fsecret', '..%2f..%2fsecret', '%2e%2e%2fsecret.jsonl']) {
      expect((await fetch(`${base}/s/${id}`)).status, id).toBe(404);
      expect((await fetch(`${base}/api/s/${id}/export`)).status, id).toBe(404);
    }
    // 删除同样拒，而且必须"没动磁盘"——只改文案不算修好
    const del = await fetch(`${base}/api/s/..%2fsecret/remove`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(del.status).toBe(404);
    expect(await readFile(join(root, 'secret.jsonl'), 'utf8')).toContain('越界可读');
    // 正常 id 不受影响：守卫不是把路由整段关掉
    expect((await fetch(`${base}/s/one`)).status).toBe(200);
    expect((await fetch(`${base}/api/s/one/export`)).status).toBe(200);
  });

  it('治理不把在用会话的 todo 侧车当残留（回归：slice 参数写错使 live 判定恒假）', async () => {
    const { ctx } = await fixture();
    // fixture 给会话 one 写过侧车，且 one 的 trace 仍在盘上。
    // 原写法 name.slice(0, -'.todo.json.length') 里 .length 被写进了引号内 → slice(0, NaN) → 空串，
    // live.has('') 恒假，于是 keep=0 时连在用会话的侧车一起进删除清单（与它自称等价的 dsh prune 不符）。
    const preview = await governancePreview(ctx, 0);
    expect(preview.expired.map((e) => e.id)).toContain('one');
    expect(preview.straySidecars.some((s) => s.path.endsWith('one.todo.json'))).toBe(false);
    // 真残留必须仍被列入：否则这条断言可以靠"干脆不报侧车"蒙过去
    await writeFile(join(ctx.traceDir, 'todo', 'ghost.todo.json'), '[]', 'utf8');
    const after = await governancePreview(ctx, 0);
    expect(after.straySidecars.some((s) => s.path.endsWith('ghost.todo.json'))).toBe(true);
  });

  it('文件路由双闸作用在归一化后的落点：白名单目录起头 + `..` 横移仍拒', async () => {
    const { base, root } = await fixture();
    // 旧实现只判原始串第一段（`split('/')[0]`）：`output/../config.json` 首段合法、落点却在项目根，
    // 于是面板白名单形同虚设（apiKey 可读、密钥可删）。
    for (const p of ['output/../config.json', 'docs/../config.json', 'output/text/../../config.json']) {
      const res = await fetch(`${base}/api/file?p=${p}`);
      expect(res.status, p).toBe(403);
      expect(await res.text(), p).toContain('白名单');
    }
    // 借白名单目录起头再越出根，同样拒
    expect((await fetch(`${base}/api/file?p=output/../../escape.txt`)).status).toBe(403);
    // 读页与删体共用同一闸；删被拒后目标文件必须仍在
    expect((await fetch(`${base}/view?p=docs/../config.json`)).status).toBe(403);
    const del = await fetch(`${base}/api/files/remove`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'output/../config.json' }),
    });
    expect(del.status).toBe(400);
    expect(await readFile(join(root, 'config.json'), 'utf8')).toContain('sk-TESTKEY-1234');
    // 合法路径不受影响：深层嵌套放行；归一化后落点仍在白名单内的写法也放行
    expect((await fetch(`${base}/api/file?p=output/jobs/j1/images/real.png`)).status).toBe(200);
    expect((await fetch(`${base}/api/file?p=docs/../output/text/note.md`)).status).toBe(200);
  });

  it('来源校验：Host 伪装与跨站写请求一律 403（本机浏览器被外部页面驱使的路子堵死）', async () => {
    const { base } = await fixture();
    const port = Number.parseInt(new URL(base).port, 10);
    const loop = `127.0.0.1:${port}`;
    // Host 伪装（DNS 重绑后外部域名也解析到 127.0.0.1）
    expect(await raw(port, 'GET', '/', { host: 'evil.test' }), 'Host 伪装').toBe(403);
    // 跨站写：Origin / Referer / Sec-Fetch-Site 任一项露馅即拒，即便 Host 合法
    expect(await raw(port, 'POST', '/api/cache/clear', { host: loop, origin: 'https://evil.test' }), '跨站 Origin').toBe(403);
    expect(await raw(port, 'POST', '/api/s/one/remove', { host: loop, referer: 'https://evil.test/p' }), '跨站 Referer').toBe(403);
    expect(await raw(port, 'POST', '/api/cache/clear', { host: loop, 'sec-fetch-site': 'cross-site' }), 'cross-site').toBe(403);
    // 同源与不带来源头的裸请求（curl / 测试）照常放行
    expect(await raw(port, 'GET', '/', { host: `localhost:${port}` }), 'localhost Host').toBe(200);
    expect(await raw(port, 'POST', '/api/cache/clear', { host: loop, origin: `http://localhost:${port}` }), '同源 Origin').toBe(200);
    expect(await raw(port, 'POST', '/api/cache/clear', { host: loop }), '无来源头').toBe(200);
  });

  it('呈现层安全：每页带 CSP；文件响应带 nosniff；主题定死深色且继承新调色板', async () => {
    const { base } = await fixture();
    const home = await (await fetch(`${base}/`)).text();
    expect(home).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(home).toContain("default-src 'none'");
    const file = await fetch(`${base}/api/file?p=output/text/note.md`);
    expect(file.headers.get('x-content-type-options')).toBe('nosniff');
    // 深色单轨：浅色主题与旧色板不得复活；新色值与 logger 调色板同源
    expect(home).not.toContain('prefers-color-scheme');
    expect(home).not.toContain('--bg:#ffffff');
    expect(home).toContain('--teal:#45e0d3');
    expect(home).toContain('--sky:#7cc7ff');
    expect(home).toContain('--mut:#a6b8d4');
    // 药丸行：工具名是主角（sky），参数摘要去色——旧琥珀不得回到 plabel
    expect(home).toContain('.pillhead b{font-weight:600;color:var(--sky)}');
    expect(home).not.toContain('.plabel{color:var(--amber)');
  });

  it('产物页=现存清单（已删行隐藏）；md 查看页渲染；缓存页与条目、清缓存', async () => {
    const { base } = await fixture();
    const files = await (await fetch(`${base}/files`)).text();
    expect(files).toContain('output/text/note.md');
    expect(files).not.toContain('gone.png');              // 不在盘的行直接不列
    expect(files).toContain('j1');                        // 按 job 分组

    const view = await (await fetch(`${base}/view?p=output%2Ftext%2Fnote.md`)).text();
    expect(view).toContain('<strong>粗</strong>');         // md 经 marked

    const cache = await (await fetch(`${base}/cache`)).text();
    expect(cache).toContain('http://x.test/c');
    const key = 'f'.repeat(32);
    expect((await fetch(`${base}/cache/k/${key}`)).status).toBe(404);   // 形状合法但不存在
    // 非法形状：用纯字面量（'..' 会被 URL 规范化掉，测不到路由校验）
    expect((await fetch(`${base}/cache/k/zz-not-hex`)).status).toBe(400);
    const entry = await (await fetch(`${base}/cache`)).text();
    const m = /\/cache\/k\/([0-9a-f]{32})/.exec(entry);
    expect(m).not.toBeNull();
    const shown = await (await fetch(`${base}/cache/k/${m?.[1]}`)).text();
    expect(shown).toContain('缓存正文ABC');

    const cleared = await (await fetch(`${base}/api/cache/clear`, { method: 'POST' })).json();
    expect(cleared.removed).toBe(1);
    expect((await (await fetch(`${base}/cache`)).text()).includes('http://x.test/c')).toBe(false);
  });

  it('todo 页按会话分组呈现清单快照', async () => {
    const { base } = await fixture();
    const html = await (await fetch(`${base}/todo`)).text();
    expect(html).toContain('核对产物');
    expect(html).toContain('▶');
  });

  it('筛选：status/profile 命中；产物 job/kind 命中；已删行恒隐藏', async () => {
    const { base } = await fixture();
    const byStatus = await (await fetch(`${base}/?status=max_turns`)).text();
    expect(byStatus).toContain('另一个会话');
    expect(byStatus).not.toContain('session_1');
    // 状态下拉恒列三项（不依赖数据面里碰巧出现过）
    expect(byStatus).toContain('轮次上限');
    const byProfile = await (await fetch(`${base}/?profile=spider`)).text();
    expect(byProfile).toContain('共 2 条');
    expect(byProfile).toContain('<option value="spider"');   // facets 取未过滤全集，下拉不得为空
    const byKind = await (await fetch(`${base}/files?kind=text`)).text();
    expect(byKind).toContain('note.md');
    expect(byKind).not.toContain('real.png');
    const byJob = await (await fetch(`${base}/files?job=j1`)).text();
    expect(byJob).toContain('real.png');                   // 在盘的 j1 产物
    expect(byJob).not.toContain('gone.png');               // 同 job 但不在盘→仍隐藏
    expect(byJob).not.toContain('note.md');
  });

  it('产物页：不写（零散）节标题、不显来源工具、会话标题回跳；列表页对话次数纯数字', async () => {
    const { base } = await fixture();
    const files = await (await fetch(`${base}/files`)).text();
    expect(files).not.toContain('<h2 style="border-bottom:1px solid var(--line);padding-bottom:4px">（零散）');
    expect(files).toContain('padding-bottom:4px">j1<');     // 真 job 仍有节标题
    expect(files).not.toContain('file-write');              // 来源工具不再展示
    expect(files).not.toContain('file-download');
    expect(files).toContain('/s/one');                      // 来源会话回跳
    expect(files).toContain('session_1');                   // 会话标题解析
    expect(files).toContain('另一个会话');
    expect(files).toContain('源URL');                       // http 来源的链接保留
    const list = await (await fetch(`${base}/`)).text();
    expect(list).toContain('<th class="num">轮次</th>');    // 列名：轮次/工具分列，均为纯数字
    expect(list).toContain('<td class="num" data-label="轮次">1</td>'); // 纯数字，无"次对话"后缀
    expect(list).not.toContain('次对话');
    expect(list).toContain('↑100');                         // token 小值原样
    expect(list).toContain('标题关键词…');                  // 搜索框提示语
  });

  it('分页：第 2 页只含尾段，pager 链接保留筛选', async () => {
    const { base, ctx } = await fixture();
    const rec = new TraceRecorder({ outputDir: ctx.traceDir });
    for (let i = 3; i <= 23; i += 1) {
      await rec.appendTitle(`bulk${i}`, `session_${i}`, 'default');
      await rec.recordRun({
        type: 'run', sessionId: `bulk${i}`, profileName: 'spider',
        startedAt: `2026-01-03T00:00:${String(i % 60).padStart(2, '0')}.000Z`, endedAt: '2026-01-03T00:01:00.000Z',
        input: `第${i}问`, turns: 1, finishReason: 'stop', toolCallsCount: 0, messages: [],
      });
    }
    const p1 = await (await fetch(`${base}/`)).text();
    expect(p1).toContain('共 23 条');
    expect(p1).toContain('第 1 / 2 页');
    expect(p1).toContain('session_23');           // 最新在前（mtime 降序）
    const p2 = await (await fetch(`${base}/?page=2`)).text();
    expect(p2).toContain('第 2 / 2 页');
    expect(p2).toContain('另一个会话');            // 旧会话被分到第二页
    expect(p2).not.toContain('session_23');
  });

  it('素材页：列 input/ 文件并可查看', async () => {
    const { base, root } = await fixture();
    await mkdir(join(root, 'input'), { recursive: true });
    await writeFile(join(root, 'input', '素材.txt'), '内容', 'utf8');
    const html = await (await fetch(`${base}/input`)).text();
    expect(html).toContain('input/素材.txt');
    expect(html).toContain('del-file');
  });

  it('行级删除：产物文件本体可删（账本保留、列表即刻消失）、缓存单条可删', async () => {
    const { base } = await fixture();
    const del = await fetch(`${base}/api/files/remove`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'output/text/note.md' }),
    });
    expect(del.status).toBe(200);
    expect((await fetch(`${base}/api/file?p=output/text/note.md`)).status).toBe(404);
    const files = await (await fetch(`${base}/files`)).text();
    expect(files).not.toContain('note.md');         // 已删→不再列（也不列"账实不符"）
    // 白名单外拒删（400 + ok:false）
    const bad = await fetch(`${base}/api/files/remove`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'src/main.ts' }),
    });
    expect(bad.status).toBe(400);
    const badBody = await bad.json();
    expect(badBody.ok).toBe(false);

    const cacheHtml = await (await fetch(`${base}/cache`)).text();
    const m = /\/cache\/k\/([0-9a-f]{32})/.exec(cacheHtml);
    expect(m).not.toBeNull();
    const r = await fetch(`${base}/api/cache/del`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: m?.[1] }),
    });
    expect((await r.json()).ok).toBe(true);
    expect((await (await fetch(`${base}/cache`)).text()).includes('http://x.test/c')).toBe(false);
  });

  it('面板内运行（网页 prompt）：空文本 400；续跑成功 303 跳回会话并落 trace', async () => {
    const { base, ctx } = await fixture();
    const empty = await fetch(`${base}/api/run`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'sessionId=two&text=', redirect: 'manual',
    });
    expect(empty.status).toBe(400);

    const run = await fetch(`${base}/api/run`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'sessionId=two&text=' + encodeURIComponent('面板里跑一轮'), redirect: 'manual',
    });
    expect(run.status).toBe(303);
    expect(run.headers.get('location')).toBe('/s/two');
    const records = await readTraceFile(join(ctx.traceDir, 'two.jsonl'));
    const runs = records.filter((r) => r.type === 'run');
    expect(runs.at(-1)).toMatchObject({ input: '面板里跑一轮', finishReason: 'stop' });
    // 续跑不重复命名：meta 仍只有原来那一条（auto）
    expect(records.filter((r) => r.type === 'meta')).toHaveLength(1);
  });

  it('新会话运行：分配 session_N 并重定向到新会话页', async () => {
    const { base } = await fixture();
    const run = await fetch(`${base}/api/run`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'profile=spider&text=' + encodeURIComponent('新开一轮'), redirect: 'manual',
    });
    expect(run.status).toBe(303);
    const loc = run.headers.get('location') ?? '';
    expect(loc).toMatch(/^\/s\//);
    const sid = decodeURIComponent(loc.slice(3));
    expect(sid).not.toBe('one');
    const page = await (await fetch(`${base}${loc}`)).text();
    expect(page).toContain('新开一轮');
    expect(page).toContain('面板回答');           // scripted provider 的回复（史实全量在盘）
    expect(page).toContain('session_2');          // 默认名分配：既有仅占用 session_1
  });

  it('设置页：全字段展示与密钥掩码；局部回写不破注释/密钥；非法值整单拒', async () => {
    const { base, root } = await fixture();
    const page = await (await fetch(`${base}/settings`)).text();
    expect(page).toContain('••••1234');                        // 密钥只露末四位
    expect(page).not.toContain('sk-TESTKEY');                  // 明文绝不进页面
    expect(page).toContain('vision');                           // supportsVision 展示
    expect(page).toMatch(/name="defaults\.maxTurns"[^>]*value="2"/);
    expect(page).toMatch(/name="cache\.ttlHours"[^>]*value="6"/); // 原值来自 config
    expect(page).toContain('name="crawl.robots"');

    const save = await fetch(`${base}/api/config`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'cache.ttlHours=1.5&cache.maxEntries=9&defaults.maxTurns=7&crawl.robots=respect&trace.autoTitle=true',
      redirect: 'manual',
    });
    expect(save.status).toBe(303);
    expect(save.headers.get('location')).toBe('/settings?saved=1');
    const text = await readFile(join(root, 'config.json'), 'utf8');
    expect(text).toContain('"ttlHours": 1.5');
    expect(text).toContain('"maxTurns": 7');
    expect(text).toContain('sk-TESTKEY-1234');                 // 回写不碰密钥行
    expect(text).toContain('密钥行注释必须原样保留');       // 注释原样
    const after = await (await fetch(`${base}/settings?saved=1`)).text();
    expect(after).toMatch(/name="cache\.ttlHours"[^>]*value="1.5"/);
    expect(after).toContain('已保存');

    const bad = await fetch(`${base}/api/config`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'cache.ttlHours=0&defaults.maxTurns=7', redirect: 'manual',
    });
    expect(bad.status).toBe(400); // 先校验后落盘：非法值在、合法值也不能单写
    const afterBad = await readFile(join(root, 'config.json'), 'utf8');
    expect(afterBad).toContain('"ttlHours": 1.5');            // 仍是上一次保存的结果
    expect(afterBad).toContain('"maxTurns": 7');              // 同单合法字段未被部分写入
  });

  it('设置保存后运行态热同步：新 profile 立即被后续 run 采用（证明 ctx 已替换）', async () => {
    const { base } = await fixture();
    const save = await fetch(`${base}/api/config`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'profile=ghost', redirect: 'manual',
    });
    expect(save.status).toBe(303);
    // 不传 profile 的运行请求会落到新默认角色 ghost——其 profile 文件不存在，
    // 报错文案应包含 ghost（若运行态未同步，这里会用 spider 成功）。
    const run = await fetch(`${base}/api/run`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'text=' + encodeURIComponent('随便'), redirect: 'manual',
    });
    expect(run.status).toBe(500);
    expect(await run.text()).toContain('ghost');
  });

  it('缓存时间点筛选：旧条目被 1h 窗口排除', async () => {
    const { base, ctx } = await fixture();
    // 把既有条目伪造成 2 小时前写入（直接改 json 里的 storedAt/expiresAt）。
    const dir = ctx.cache.dir;
    const names = (await (await import('node:fs/promises')).readdir(dir)).filter((n) => n.endsWith('.json'));
    expect(names.length).toBe(1);
    const path = join(dir, names[0] as string);
    const rec = JSON.parse(await readFile(path, 'utf8')) as { storedAt: number; expiresAt: number; body: string; label: string; key: string };
    const back = 2 * 3_600_000;
    await writeFile(path, JSON.stringify({ ...rec, storedAt: rec.storedAt - back, expiresAt: rec.expiresAt - back }), 'utf8');

    const all = await (await fetch(`${base}/cache`)).text();
    expect(all).toContain('http://x.test/c');
    const recent = await (await fetch(`${base}/cache?since=1h`)).text();
    expect(recent).not.toContain('http://x.test/c');
    const week = await (await fetch(`${base}/cache?since=7d`)).text();
    expect(week).toContain('http://x.test/c');
  });

  it('窄窗自适应：圆点轨道占 grid 列而非隐藏浮层；宽表包横向滚动容器', async () => {
    const { base } = await fixture();
    const tl = await (await fetch(`${base}/s/one`)).text();
    // 结构：正文与轨道是 .tl 的两列，轨道在正文之后（不再浮在视口右侧被 media 查询砍掉）
    expect(tl).toContain('<div class="tl"><div>');
    expect(tl.indexOf('class="rail"')).toBeGreaterThan(tl.indexOf('class="msg user"'));
    // 旧策略残留必须消失：窄屏隐藏轨道 / 固定右侧浮层
    expect(tl).not.toContain('.rail{display:none}');
    expect(tl).not.toContain('.rail{position:fixed');
    expect(tl).toContain('.tl{display:grid;grid-template-columns:minmax(0,1fr) 18px');
    // 查看器成块且受宽度限制（早前 CSS 丢过一次）
    expect(tl).toContain('viewer{display:block;min-width:0}');
    for (const path of ['/', '/files', '/cache', '/input', '/settings']) {
      const page = await (await fetch(`${base}${path}`)).text();
      if (page.includes('<table>')) {expect(page, path).toContain('<div class="scrollx">');}
    }
  });

  it('端口占用 fail-loud（EADDRINUSE 由调用方成消息）', async () => {
    const { base } = await fixture();
    const port = Number.parseInt(new URL(base).port, 10);
    await expect(startPanel((await fixture()).ctx, port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  // —— 面板升级：仪表盘 / 能力 / 帮助 / 治理 / 导出 / 进度 ——

  it('工作台：聚合统计与角色下拉来自同一份 trace', async () => {
    const { base } = await fixture();
    const page = await (await fetch(`${base}/dashboard`)).text();
    expect(page).toContain('工作台');
    expect(page).toContain('最近会话');
    expect(page).toContain('session_1');
    expect(page).toContain('spider');           // 角色下拉已注入，不再是占位符
    expect(page).toContain('100');              // promptTokens 聚合
    expect(page).not.toContain('__PROFILES__');
  });

  it('能力页：角色从 profiles 读、工具域静态展示项目能力', async () => {
    const { base } = await fixture();
    const page = await (await fetch(`${base}/capabilities`)).text();
    expect(page).toContain('角色与工具');
    expect(page).toContain('spider');
    expect(page).toContain('web-fetch');
    expect(page).toContain('单一输出闸门');
  });

  it('帮助页：命令对照覆盖 prune/continue/review/doctor 与快捷键', async () => {
    const { base } = await fixture();
    const page = await (await fetch(`${base}/help`)).text();
    expect(page).toContain('dsh prune');
    expect(page).toContain('dsh continue');
    expect(page).toContain('dsh trace review');
    expect(page).toContain('dsh doctor');
    expect(page).toContain('<kbd>/</kbd>');
  });

  it('设置页：新增并发上限与缓存断点列可见', async () => {
    const { base } = await fixture();
    const page = await (await fetch(`${base}/settings`)).text();
    expect(page).toContain('name="defaults.maxParallelTools"');
    expect(page).toContain('缓存断点');
    expect(page).toContain('并发上限');
  });

  it('治理页：keep=0 预览全量会话，执行后仍返回 303 且目录可读', async () => {
    const { base } = await fixture();
    const preview = await (await fetch(`${base}/governance?keep=0`)).text();
    expect(preview).toContain('治理与核对');
    expect(preview).toContain('session_1');
    const res = await fetch(`${base}/api/governance`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'scope=traces&keep=0', redirect: 'manual',
    });
    expect(res.status).toBe(303);
    const after = await (await fetch(`${base}/`)).text();
    expect(after).toContain('没有匹配的会话');
  });

  it('导出：会话 Markdown 由原始 trace 渲染，含轮次与提问', async () => {
    const { base } = await fixture();
    const res = await fetch(`${base}/api/s/one/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/markdown');
    const md = await res.text();
    expect(md).toContain('# session_1');
    expect(md).toContain('## 第 1 轮');
    expect(md).toContain('抓取测试页');
  });

  it('运行中状态：无任务时返回空数组', async () => {
    const { base } = await fixture();
    const body = await (await fetch(`${base}/api/runs`)).json() as { runs: readonly unknown[] };
    expect(body.runs).toEqual([]);
  });

  it('列表排序：sort=tokens 下拉选中态透传', async () => {
    const { base } = await fixture();
    const page = await (await fetch(`${base}/?sort=tokens`)).text();
    expect(page).toContain('<option value="tokens" selected>token 最多</option>');
  });
});
