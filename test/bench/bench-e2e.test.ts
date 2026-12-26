/**
 * bench-e2e.test.ts —— 平台契约的整机验收：真启动 ./dsh，真临时目录，假模型
 *
 * 单元测覆盖不了的东西才值得起进程：六参数形态能不能被解析器认下、落盘会不会漏到
 * 仓库根（跨题串数据）、`<hb_result>` 是不是 stdout 上唯一的一组标记、哨兵 key 会不会
 * 从某条缝里渗进产物与轨迹。模型用 node:http 内建服务扮演（绑 127.0.0.1 随机口），
 * 零真实凭据、零外网——这是"跑真实评测前必须过一次"的那道自测。
 */
import { createServer, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { RESULT_OPEN, RESULT_CLOSE } from '../../src/bench/contract.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DSH = join(REPO, 'dsh');
const PROMPT = '  求 19 与 23 的和。\n![示意图](https://example.test/math.png)\n写入 answer.txt。  ';
const SENTINEL = 'sentinel-K-3f9a2c7e';

/** mock 服务收到的请求记录：证明探测链与模型名传递都走对了。 */
interface MockSeen {
  readonly hits: string[];
  readonly urls: string[];
  chatModels: string[];
  lastAuth: string | undefined;
}
const seen: MockSeen = { hits: [], urls: [], chatModels: [], lastAuth: undefined };

let server: Server;
let port = 0;

/**
 * 扮演平台网关：GET /models 给清单；POST /chat/completions 脚本两步——
 * 第一步必调 file-write 写 answer.txt，第二步收到 tool 结果后给最终文本。
 * 工具参数名必须与 FileWriteTool 的 schema 一致（filename/content），写错就是自测在骗自己。
 */
function makeMock(): Server {
  return createServer((req, res) => {
    const raw = req.url ?? '';
    seen.urls.push(raw);
    const url = raw.split('?')[0] ?? ''; // 平台地址可能带查询串，路由判定先看路径
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.endsWith('/models') && req.method === 'GET') {
      seen.hits.push('models');
      seen.lastAuth = req.headers.authorization;
      if (seen.lastAuth !== `Bearer ${SENTINEL}`) {json(401, { error: 'bad auth' });return;}
      json(200, { object: 'list', data: ['mock-eval-model', 'other-v4-flash', 'deepseek-flash-1214'].map((id) => ({ id, object: 'model' })) });
      return;
    }
    if (url.endsWith('/chat/completions') && req.method === 'POST') {
      seen.hits.push('chat');
      let raw = '';
      req.on('data', (chunk) => {raw += String(chunk);});
      req.on('end', () => {
        const body = JSON.parse(raw) as { model: string; stream?: boolean; messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> };
        if (wireTools.length === 0) {wireTools = body.tools?.map((tool) => tool.function.name) ?? [];}
        seen.chatModels.push(body.model);
        wireUser = body.messages.find((m) => m.role === 'user')?.content;
        wireUsers.push(wireUser);
        const didTool = body.messages.some((m) => m.role === 'tool');
        const message = didTool
          ? { role: 'assistant', content: '19 与 23 的和是 42。已把结果写入 answer.txt。' }
          : {
              role: 'assistant', content: null,
              tool_calls: [{
                id: 'call-1', type: 'function',
                function: { name: 'file-write', arguments: JSON.stringify({ filename: 'answer.txt', content: '42' }) },
              }],
            };
        if (body.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const delta = didTool
            ? { content: message.content ?? '' }
            : { tool_calls: (message.tool_calls ?? []).map((call, index) => ({ index, id: call.id, type: 'function', function: call.function })) };
          res.write(`data: ${JSON.stringify({ id: 'cmpl-mock', model: body.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: 'cmpl-mock', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: didTool ? 'stop' : 'tool_calls' }] })}\n\n`);
          res.end('data: [DONE]\n\n');
          return;
        }
        json(200, {
          id: 'cmpl-mock', model: body.model,
          choices: [{ index: 0, message, finish_reason: didTool ? 'stop' : 'tool_calls' }],
          usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
        });
      });
      return;
    }
    json(404, { error: 'not found' });
  });
}

/** 深度检查 JSON 值里是否存在数组。 */
function hasArray(value: unknown): boolean {
  if (Array.isArray(value)) {return true;}
  if (value !== null && typeof value === 'object') {return Object.values(value).some(hasArray);}
  return false;
}

// "仓外零污染"必须按**具体路径**断言，不能拿全局 git status 或仓库根清单当基线：
// 那两类快照会把无关活动（编辑器写了文件、另一个会话落了 trace）也算成失败，是偶发误报的来源。
// 这里只钉评测真会写的四条路径 + 持久镜像目录。
async function namesUnder(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true }).catch(() => [])).map(String).sort();
}

let workdir = '';
let stdout = '';
let stderr = '';
let beforeTraces: string[] = [];
let beforeCache: string[] = [];
let beforeMemory: string[] = [];
let beforeOutput: string[] = [];
let beforeMirror: string[] = [];
let wireUser: unknown;
const wireUsers: unknown[] = [];
let wireTools: string[] = [];

describe('bench 整机链路（mock 网关 + 真进程）', () => {
  beforeAll(async () => {
    server = makeMock();
    await new Promise<void>((done) => {server.listen(0, '127.0.0.1', () => {done();});});
    const addr = server.address();
    if (addr === null || typeof addr === 'string') {throw new Error('mock 服务未拿到端口');}
    port = addr.port;

    workdir = await mkdtemp(join(tmpdir(), 'myharness-bench-e2e-'));
    // 独立 fixture 配置：不吃个人 config（不烧真 Tavily 额度，也不被代理配置搅局）。
    const fixture = {
      llmProviders: [{ type: 'openai-chat', baseUrl: 'http://127.0.0.1:9/none', model: 'placeholder', apiKey: 'unused' }],
      defaults: { maxTurns: 6, temperature: 0.2, topP: 1, maxTokens: 512 },
      search: { keys: { tavily: 'fake-tavily' } },
      profile: 'bench',
      traceDir: 'traces',
      // dsh is a regular file, so creating a mirror directory here must fail without blocking submission.
      bench: { supportsVision: true, persist: true, persistDir: 'dsh' },
    };
    const configPath = join(workdir, 'bench-config.json');
    await writeFile(configPath, JSON.stringify(fixture), 'utf8');

    beforeTraces = await namesUnder(join(REPO, 'traces'));
    beforeCache = await namesUnder(join(REPO, '.cache', 'web'));
    beforeMemory = await namesUnder(join(REPO, 'memory'));
    beforeOutput = await namesUnder(join(REPO, 'output'));
    beforeMirror = await namesUnder(join(REPO, 'bench-runs'));

    const env = { ...process.env };
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']) {delete env[k];}
    const run = await execFileAsync(
      DSH,
      ['--config', configPath, '--baseurl', `http://127.0.0.1:${port}/v1?api-version=2026-12`, '--key', SENTINEL,
        'prompt', PROMPT],
      { cwd: workdir, env, timeout: 100_000, maxBuffer: 8 * 1024 * 1024 },
    );
    stdout = run.stdout;
    stderr = run.stderr;
  }, 110_000);

  afterAll(async () => {
    await new Promise<void>((done) => {server.close(() => {done();});});
    await rm(workdir, { recursive: true, force: true });
  });

  it('退出码 0；stdout 上恰有一组标记，标记内是单个 JSON 对象', () => {
    const open = RESULT_OPEN;
    const close = RESULT_CLOSE;
    const i = stdout.indexOf(open);
    const j = stdout.indexOf(close);
    expect(i, `stdout 没有结果块（stderr: ${stderr.slice(0, 800)}）`).toBeGreaterThanOrEqual(0);
    expect(j).toBeGreaterThan(i);
    expect(stdout.indexOf(open, i + 1)).toBe(-1);
    const block = JSON.parse(stdout.slice(i + open.length, j).trim()) as Record<string, unknown>;
    expect(wireUser).toEqual([{ type: 'text', text: PROMPT }, { type: 'image_url', image_url: { url: 'https://example.test/math.png' } }]);
    expect(stderr.split('\n')[0]).toContain('平台模型主机 127.0.0.1');
    expect(stderr).toContain('本地镜像未完成，不影响交卷');
    expect(Object.keys(block).sort()).toEqual(['answer', 'outputs', 'trace']);
  });

  it('首轮请求只声明评测角色保留的工具，仍能读文档和写产物', () => {
    // file-download 是 12-16 复盘后加的：minimax 题撞上一份 1.4MB 的 hkexnews PDF，
    // web-fetch 的二进制指引让它去下载再读，但工具面里没有 file-download——指引成了死胡同。
    expect(wireTools).toEqual(['web-search', 'web-fetch', 'web-render', 'site-crawl', 'platform-extract', 'file-read', 'image-view', 'file-write', 'file-info', 'file-download', 'document-read']);
  });

  it('三字段齐备且形状合法：answer 含 42、outputs 有 answer.txt、trace 为绝对 .jsonl', () => {
    const block = JSON.parse(stdout.slice(
      stdout.indexOf(RESULT_OPEN) + RESULT_OPEN.length, stdout.indexOf(RESULT_CLOSE),
    ).trim()) as { answer: string; outputs: Array<{ path: string; content: string }>; trace: string };
    expect(typeof block.answer).toBe('string');
    expect(block.answer).toContain('42');
    expect(block.outputs.map((o) => o.path)).toContain('answer.txt');
    for (const o of block.outputs) {expect(o.content.trim()).not.toBe('');}
    expect(isAbsolute(block.trace)).toBe(true);
    expect(block.trace.endsWith('.jsonl')).toBe(true);
  });

  it('产物真实存在：answer.txt 落在工作目录且内容为 42', async () => {
    expect(await readFile(join(workdir, 'answer.txt'), 'utf8')).toBe('42');
  });

  it('轨迹逐行合法：完整对象、无空行、seq 连续、role 合法、无数组字段', async () => {
    const block = JSON.parse(stdout.slice(
      stdout.indexOf(RESULT_OPEN) + RESULT_OPEN.length, stdout.indexOf(RESULT_CLOSE),
    ).trim()) as { trace: string };
    const raw = await readFile(block.trace, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw.includes('\n\n')).toBe(false); // 空行即违规
    const lines = raw.split('\n').filter((l) => l !== '');
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {expect(JSON.parse(line)).not.toHaveProperty('usage');} // 用量只进本地镜像
    let seq = 0;
    for (const line of lines) {
      const obj = JSON.parse(line) as Record<string, unknown>;
      expect(obj['seq']).toBe(seq);
      seq += 1;
      expect(['user', 'assistant', 'tool']).toContain(obj['role']);
      expect(typeof obj['turn']).toBe('number');
      expect(typeof obj['time']).toBe('number');
      expect(hasArray(obj), line).toBe(false);
    }
  });

  it('凭据卫生：哨兵 key 不在 stdout/stderr/轨迹/产物任何一处', async () => {
    expect(stdout).not.toContain(SENTINEL);
    expect(stderr).not.toContain(SENTINEL);
    const block = JSON.parse(stdout.slice(
      stdout.indexOf(RESULT_OPEN) + RESULT_OPEN.length, stdout.indexOf(RESULT_CLOSE),
    ).trim()) as { trace: string; outputs: Array<{ path: string }> };
    expect(await readFile(block.trace, 'utf8')).not.toContain(SENTINEL);
    for (const o of block.outputs) {
      expect(await readFile(join(workdir, o.path), 'utf8').catch(() => '<unreadable>')).not.toContain(SENTINEL);
    }
    // mock 端确实用 Bearer 收到了 key（证明卫生不是"根本没带凭据"的假阳性）。
    expect(seen.lastAuth).toBe(`Bearer ${SENTINEL}`);
  });

  /**
   * 附件链接遮蔽（平台文档要求："轨迹中只保留附件编号，省略带签名的链接"）。
   * 题面里的 URL 就是本 fixture 的 PROMPT 所带的那条；交卷体里不得出现，但显示名要留住，
   * 否则轨迹里看不出"模型当时面对过一个附件"。
   */
  it('交卷轨迹不含题面附件 URL，但附件编号留住', async () => {
    const block = JSON.parse(stdout.slice(
      stdout.indexOf(RESULT_OPEN) + RESULT_OPEN.length, stdout.indexOf(RESULT_CLOSE),
    ).trim()) as { trace: string; answer: string };
    const raw = await readFile(block.trace, 'utf8');
    expect(raw).not.toContain('example.test/math.png');
    expect(raw).toContain('示意图');
    expect(block.answer).not.toContain('example.test/math.png');
  });

  it('模型名探测链：先 GET /models，chat 请求用清单中的目标 Flash 而非首项', () => {
    expect(seen.hits[0]).toBe('models');
    expect(seen.chatModels.length).toBeGreaterThanOrEqual(2);
    expect([...new Set(seen.chatModels)]).toEqual(['deepseek-flash-1214']);
  });

  it('bench.supportsVision=false 时题面按纯文本发出（开关真接线，不只是复盘字段）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myharness-novision-'));
    try {
      const fixture = JSON.parse(await readFile(join(workdir, 'bench-config.json'), 'utf8')) as Record<string, unknown>;
      fixture.bench = { supportsVision: false, persist: false };
      await writeFile(join(dir, 'config.json'), JSON.stringify(fixture));
      const before = wireUsers.length;
      await execFileAsync(DSH, ['--baseurl', `http://127.0.0.1:${port}/v1?api-version=2026-12`, '--key', SENTINEL,
        'prompt', PROMPT], { cwd: dir, timeout: 20_000 });
      expect(wireUsers.length).toBeGreaterThan(before);
      expect(wireUsers.at(-1)).toBe(PROMPT); // 图片不再注入：题面原样作为字符串发出
    } finally {await rm(dir, { recursive: true, force: true });}
  }, 25_000);

  it('工作目录之外零污染：评测会写的每条路径前后一致', async () => {
    expect(await namesUnder(join(REPO, 'traces'))).toEqual(beforeTraces);   // 内部 trace 钉在题内
    expect(await namesUnder(join(REPO, '.cache', 'web'))).toEqual(beforeCache); // 只读缓存不落新条目
    expect(await namesUnder(join(REPO, 'memory'))).toEqual(beforeMemory);   // 角色没有 memory-write
    expect(await namesUnder(join(REPO, 'output'))).toEqual(beforeOutput);   // 产物落在题内而不是仓根
    expect(await namesUnder(join(REPO, 'bench-runs'))).toEqual(beforeMirror);
  });

  it('平台地址的查询串留在查询位（旧拼接会把路径拼到查询后面）', () => {
    const hits = seen.urls.filter((u) => (u.split('?')[0] ?? '').includes('/v1/'));
    expect(hits.length).toBeGreaterThanOrEqual(3);
    for (const hit of hits) {
      const parsed = new URL(hit, 'http://placeholder');
      expect(['/v1/models', '/v1/chat/completions']).toContain(parsed.pathname);
      expect(parsed.searchParams.get('api-version')).toBe('2026-12');
    }
  });

  // 缺省取向就是这个用例：坏代理不阻断作答，只警告。反面实测过——缺省 fail 时
  // 代理软件没开的那场跑分 5 题全在 3 秒内交"没运行"，0 token、0 分。
  it('坏代理时缺省降级直连：显式警告后照常作答', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myharness-proxy-direct-'));
    try {
      const fixture = JSON.parse(await readFile(join(workdir, 'bench-config.json'), 'utf8')) as Record<string, unknown>;
      // HTTPS 打到 HTTP mock：TLS 握手必然失败，是可重复的坏代理，不赌端口是否空闲。
      fixture.network = { proxy: `https://127.0.0.1:${port}` };
      fixture.bench = { persist: false };
      await writeFile(join(dir, 'config.json'), JSON.stringify(fixture));
      const direct = await execFileAsync(DSH, ['--baseurl', `http://127.0.0.1:${port}/v1`, '--key', SENTINEL, 'prompt', PROMPT],
        { cwd: dir, timeout: 15_000 });
      expect(direct.stderr).toContain('已绕过代理直连');
      expect(direct.stderr).toContain('真实 IP');
      expect(direct.stdout).toContain(RESULT_OPEN);
      expect(await readFile(join(dir, 'answer.txt'), 'utf8')).toBe('42');
    } finally {await rm(dir, { recursive: true, force: true });}
  }, 20_000);

  it('坏代理显式设 fail：不发目标请求，交失败说明并留下本地镜像', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myharness-proxy-fail-'));
    const mirror = join(REPO, 'bench-runs-e2e-blocked');
    try {
      const calls = seen.hits.length;
      const fixture = JSON.parse(await readFile(join(workdir, 'bench-config.json'), 'utf8')) as Record<string, unknown>;
      fixture.network = { proxy: `https://127.0.0.1:${port}`, proxyOnUnavailable: 'fail' };
      fixture.bench = { persist: true, persistDir: 'bench-runs-e2e-blocked' };
      await writeFile(join(dir, 'config.json'), JSON.stringify(fixture));
      const failed = await execFileAsync(DSH, ['--baseurl', `http://127.0.0.1:${port}/v1`, '--key', SENTINEL, 'prompt', '测试代理'],
        { cwd: dir, timeout: 15_000 });
      const block = JSON.parse(failed.stdout.split(RESULT_OPEN)[1]?.split(RESULT_CLOSE)[0] ?? '') as { answer: string; outputs: unknown[]; trace: string };
      expect(failed.stdout.split(RESULT_OPEN)).toHaveLength(2);
      expect(block.answer).toContain('PROXY_UNAVAILABLE');
      expect(block.outputs).toEqual([]);
      expect(await readFile(block.trace, 'utf8')).toContain('测试代理');
      expect(seen.hits).toHaveLength(calls);
      expect(failed.stderr).not.toContain(SENTINEL);
      // 失败也必须可见：此前这条短路路径一行镜像都不写，只能靠平台数字倒推发生了什么。
      const row = JSON.parse((await readFile(join(mirror, 'index.jsonl'), 'utf8')).trim()) as Record<string, unknown>;
      expect(row.egress).toBe('blocked');
      expect(row.finishReason).toBe('proxy-unavailable');
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(mirror, { recursive: true, force: true });
    }
  }, 20_000);

  it('内部状态落在工作目录（跨题隔离）：traces/ 与 hb-trace.jsonl 都在题内', async () => {
    const entries = await readdir(workdir);
    expect(entries).toContain('traces');
    expect(entries).toContain('hb-trace.jsonl');
    // 镜像指向了一个普通文件（persistDir='dsh'），必须失败但不影响交卷；因此不该出现镜像目录。
    expect(await namesUnder(join(REPO, 'bench-runs'))).toEqual(beforeMirror);
  });
});
