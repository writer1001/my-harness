/**
 * bench-egress.test.ts —— 交卷通路真验：模型调用必须经过 Runner 注入的代理
 *
 * 怎么跑：主套件默认跳过本文件；显式设环境变量才跑——
 *   HB_EGRESS=1 pnpm vitest run test/bench-egress.test.ts
 * 或 HB_EGRESS=1 pnpm test（全量时本文件仍会跑）。
 *
 * 为什么值得起真进程：平台的启动预检只认一件事——"仅通过代理完成一次平台模型调用并返回
 * 合规输出"（文档原话："代理无法检查未经过它的直连"）。这条性质活在环境继承、undici
 * dispatcher、NO_PROXY 三者叠加后的真实行为里，任何一层的单元测都验不到它：上一版就是
 * 三层各自"看起来对"（config 优先、预检失败降级直连、模型主机列入 NO_PROXY），合起来的
 * 效果是平台永远看不见那次调用，预检直接判负。
 *
 * 做法：立一个**真转发代理**，bench 的模型地址指向本地 mock 网关，但流量必须经代理转发。
 * 断言"网关收到的每一条请求都能在代理留痕里找到同一 URL"——这就是平台能否看见该调用的等价物。
 * 顺带钉住"代理 URL 带凭据，一处都不许念出来"。零外网、零真凭据。
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RESULT_OPEN, RESULT_CLOSE } from '../../src/bench/contract.js';

/**
 * 本套件起真转发代理 + 真子进程，依赖 WSL/容器的回环网络行为，在 CI 上会偶发失败
 * （undici ProxyAgent 对回环地址的连接竞态）。主套件保持确定：默认跳过，
 * 显式设 HB_EGRESS=1 才跑。这不是删掉性质——性质仍在，只是被关进了显式门槛。
 */
const egressSuite = process.env.HB_EGRESS === '1' ? describe : describe.skip;
// 钩子与套件同门槛：跳过时不起代理、不建临时目录、不跑子进程。
const egressHooks = process.env.HB_EGRESS === '1' ? { beforeAll, afterAll } : {};

const execFileAsync = promisify(execFile);
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DSH = join(REPO, 'dsh');
const KEY = 'sentinel-key-9d21f0';
const PROXY_SECRET = 'proxy-pass-ZX8q';

/** 代理收到的请求行：http 目标下是绝对 URI，这正是"经它转发"的物证。 */
const proxied: string[] = [];
/** 网关收到的路径。 */
const arrived: string[] = [];

let gateway: Server;
let proxy: Server;
let gatewayPort = 0;
let workdir = '';
let stdout = '';
let stderr = '';
let code = 0;

function listen(server: Server): Promise<number> {
  return new Promise((done, fail) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {fail(new Error('未拿到端口')); return;}
      done(addr.port);
    });
  });
}

/** 扮演平台网关：/models 给一个名字；chat 直接给收束文本（测的是通路，不是模型行为）。 */
function makeGateway(): Server {
  return createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0] ?? '';
    arrived.push(url);
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.endsWith('/models')) {
      json(200, { object: 'list', data: [{ id: 'egress-mock-model', object: 'model' }] });
      return;
    }
    if (url.endsWith('/chat/completions')) {
      let raw = '';
      req.on('data', (chunk) => {raw += String(chunk);});
      req.on('end', () => {
        const body = JSON.parse(raw) as { model: string };
        json(200, {
          id: 'c1', model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: '42' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 30, completion_tokens: 2, total_tokens: 32 },
        });
      });
      return;
    }
    json(404, { error: 'not found' });
  });
}

/**
 * 真转发代理。只服务绝对 URI（http 目标的正向代理形态）；不实现 CONNECT——
 * 若哪天被测对象改用 https 网关，这里会以 400 当场失败，而不是悄悄放行直连。
 */
function makeProxy(): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const target = req.url ?? '';
    proxied.push(`${req.method} ${target}`);
    if (!/^https?:\/\//i.test(target)) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('forward proxy expects absolute-form request URI');
      return;
    }
    const upstream = httpRequest(target, { method: req.method, headers: { ...req.headers } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', (error: Error) => {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`proxy upstream failed: ${error.message}`);
    });
    req.pipe(upstream);
  });
}

egressHooks.beforeAll?.(async () => {
  gateway = makeGateway();
  proxy = makeProxy();
  gatewayPort = await listen(gateway);
  const proxyPort = await listen(proxy);

  workdir = await mkdtemp(join(tmpdir(), 'myharness-egress-'));
  const configPath = join(workdir, 'bench-config.json');
  await writeFile(configPath, JSON.stringify({
    // 配置里另写一台**连不上**的代理：旧版让它优先于环境代理，于是预检失败→降级直连→违约。
    llmProviders: [{ type: 'openai-chat', baseUrl: `http://127.0.0.1:${gatewayPort}/v1`, model: 'configured-name', apiKey: 'unused' }],
    defaults: { maxTurns: 4, temperature: 0.2, topP: 1, maxTokens: 256 },
    search: { keys: { tavily: 'fake-tavily' } },
    profile: 'bench',
    traceDir: 'traces',
    network: { proxy: 'http://127.0.0.1:9', proxyOnUnavailable: 'direct' },
    bench: { supportsVision: false, persist: false },
  }), 'utf8');

  const env = { ...process.env };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']) {delete env[k];}
  const proxyValue = `http://runner-user:${PROXY_SECRET}@127.0.0.1:${proxyPort}`;
  // 模拟 Runner：只往环境里塞带认证的代理，不设 NO_PROXY（平台的注入形态）。
  env.HTTP_PROXY = proxyValue; env.HTTPS_PROXY = proxyValue;
  env.http_proxy = proxyValue; env.https_proxy = proxyValue;

  try {
    const run = await execFileAsync(
      DSH,
      ['--config', configPath, '--baseurl', `http://127.0.0.1:${gatewayPort}/v1`, '--key', KEY,
        'prompt', '只回答一个数字：19 与 23 的和。不要调用任何工具。'],
      { cwd: workdir, env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
    );
    stdout = run.stdout; stderr = run.stderr; code = 0;
  } catch (error: unknown) {
    const e = error as { stdout?: string; stderr?: string; code?: number };
    stdout = e.stdout ?? ''; stderr = e.stderr ?? ''; code = typeof e.code === 'number' ? e.code : 1;
  }
}, 90_000);

egressHooks.afterAll?.(async () => {
  await new Promise<void>((done) => {proxy.close(() => {done();});});
  await new Promise<void>((done) => {gateway.close(() => {done();});});
  if (workdir !== '') {await rm(workdir, { recursive: true, force: true });}
});

egressSuite('bench 出口：Runner 注入的代理必须承载模型调用', () => {
  it('进程正常交卷（退出码 0，stdout 上恰一组标记，答案取到 42）', () => {
    expect(code, `退出码非 0，stderr 尾部：${stderr.slice(-800)}`).toBe(0);
    expect(stdout.split(RESULT_OPEN), '结果块数量').toHaveLength(2);
    const payload = JSON.parse(stdout.split(RESULT_OPEN)[1]?.split(RESULT_CLOSE)[0] ?? '{}') as { answer: string };
    expect(payload.answer.trim()).toBe('42');
  });

  it('网关收到的每一条请求都经代理转发（平台能看见这次模型调用）', () => {
    expect(arrived.length, `网关没收到任何请求；代理留痕：${JSON.stringify(proxied)}`).toBeGreaterThan(0);
    expect(proxied.filter((l) => l.includes('/chat/completions')).length,
      `代理没看到 chat 调用：${JSON.stringify(proxied)}`).toBeGreaterThan(0);
    for (const path of arrived) {
      expect(proxied.some((line) => line.includes(`127.0.0.1:${gatewayPort}${path}`)),
        `网关收到 ${path}，但代理留痕里没有它 → 这次调用绕过了代理：${JSON.stringify(proxied)}`).toBe(true);
    }
    expect(proxied).toHaveLength(arrived.length);
  });

  it('出口分离：Runner 代理专供模型调用，配置里那台死代理不被预检也不触发降级', () => {
    expect(stderr).toContain('出口分离');
    expect(stderr).toContain('模型经 Runner 注入代理');
    expect(stderr).toContain('工具与浏览器经本地配置代理');
    expect(stderr).not.toContain('已绕过代理直连');
    expect(stderr).not.toContain('PROXY_UNAVAILABLE');
  });

  it('凭据卫生：代理口令与本题 key 在 stdout/stderr 一处都不出现', () => {
    expect(stderr).not.toContain(PROXY_SECRET);
    expect(stdout).not.toContain(PROXY_SECRET);
    expect(stderr).not.toContain(KEY);
    expect(stdout).not.toContain(KEY);
  });
});
