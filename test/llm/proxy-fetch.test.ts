/**
 * proxy-fetch.test.ts —— 模型专用代理 fetch 的转发、认证与全局隔离
 *
 * 评测里模型必须经 Runner 注入的代理（常带 Basic 凭据）进出，而工具的全局 fetch
 * 不能被它绑住。这里起真目标服务器与真正向代理验证：显式 fetchImpl 的每条请求
 * 都过代理并带 Proxy-Authorization，且全局 fetch 不经过该代理。
 */
import { createServer, request as httpRequest, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { TLSSocket, createSecureContext } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProxyFetch, isTlsFailure, OpenAICompatibleProvider } from '../../src/implementations/llm/index.js';
import { createUserMessage } from '../../src/core/agent-loop/messages.js';
import { extractText } from '../../src/core/agent-loop/index.js';

let target: Server;
let proxy: Server;
let mitm: Server;
let targetPort = 0;
let proxyPort = 0;
let mitmPort = 0;
const proxyRequests: { url: string; auth: string | undefined }[] = [];
const connects: { target: string; auth: string | undefined }[] = [];
const mitmSockets = new Set<Socket>();
const CERT = readFileSync(fileURLToPath(new URL('./fixtures/mitm-server-cert.pem', import.meta.url)), 'utf8');
const KEY = readFileSync(fileURLToPath(new URL('./fixtures/mitm-server-key.pem', import.meta.url)), 'utf8');

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {reject(new Error('no port')); return;}
      resolve(addr.port);
    });
  });
}

beforeAll(async () => {
  target = createServer((req, res) => {
    if (req.url === '/ping') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pong');
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {body += chunk;});
    req.on('end', () => {
      const stream = (JSON.parse(body) as { stream?: boolean }).stream === true;
      if (stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '4' }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '2' }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`,
          'data: [DONE]',
          '',
        ].join('\n\n'));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'c1', object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: '42' }, finish_reason: 'stop' }],
        }));
      }
    });
  });
  proxy = createServer((req, res) => {
    const targetUrl = req.url ?? '';
    proxyRequests.push({ url: targetUrl, auth: req.headers['proxy-authorization'] });
    const up = httpRequest(targetUrl, { method: req.method, headers: req.headers }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', () => {res.writeHead(502); res.end();});
    req.pipe(up);
  });
  mitm = createServer();
  mitm.on('connection', (socket) => {
    mitmSockets.add(socket);
    socket.on('close', () => {mitmSockets.delete(socket);});
  });
  mitm.on('connect', (req, clientSocket, head) => {
    connects.push({ target: req.url ?? '', auth: req.headers['proxy-authorization'] });
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) {clientSocket.unshift(head);}
    const secure = new TLSSocket(clientSocket as Socket, {
      isServer: true, secureContext: createSecureContext({ key: KEY, cert: CERT }),
    });
    let buffered = '';
    secure.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      if (buffered.includes('\r\n\r\n')) {
        secure.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
      }
    });
    secure.on('error', () => {secure.destroy(); clientSocket.destroy();});
    clientSocket.on('error', () => {/* 测试客户端主动断连 */});
  });
  targetPort = await listen(target);
  proxyPort = await listen(proxy);
  mitmPort = await listen(mitm);
});

afterAll(async () => {
  proxy.closeAllConnections();
  target.closeAllConnections();
  for (const socket of mitmSockets) {socket.destroy();}
  mitm.closeAllConnections();
  await new Promise<void>((done) => {proxy.close(() => {done();});});
  await new Promise<void>((done) => {target.close(() => {done();});});
  await new Promise<void>((done) => {mitm.close(() => {done();});});
});

describe('createProxyFetch', () => {
  it('显式 fetch 与 LLM 流式/非流式调用都经带凭据代理；全局 fetch 不被绑到该代理', async () => {
    const proxyFetch = createProxyFetch({ proxy: `http://benchuser:benchpass@127.0.0.1:${proxyPort}` });
    const provider = new OpenAICompatibleProvider({
      supportsVision: false, name: 'openai-chat', apiKey: 'k', model: 'm',
      baseUrl: `http://127.0.0.1:${targetPort}/v1`, fetchImpl: proxyFetch, maxRetries: 0,
    });

    const chat = await provider.chat([createUserMessage('q')], {});
    expect(extractText(chat.message)).toBe('42');

    const deltas: string[] = [];
    for await (const chunk of provider.chatStream([createUserMessage('q')], {})) {
      if (chunk.type === 'text-delta') {deltas.push(chunk.delta);}
    }
    expect(deltas.join('')).toBe('42');

    const chatCalls = proxyRequests.filter((r) => r.url.includes('/chat/completions'));
    expect(chatCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of chatCalls) {
      expect(call.auth).toMatch(/^Basic /);
    }

    const before = proxyRequests.length;
    const direct = await fetch(`http://127.0.0.1:${targetPort}/ping`);
    expect(await direct.text()).toBe('pong');
    expect(proxyRequests).toHaveLength(before);
  });

  it('HTTPS 目标经 CONNECT 隧道并用临时 CA 校验证书，代理认证随 CONNECT 发送', async () => {
    const proxyFetch = createProxyFetch({ proxy: `http://benchuser:benchpass@127.0.0.1:${mitmPort}`, ca: CERT });
    const res = await proxyFetch('https://bench.example.test/models');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(connects.at(-1)?.target).toBe('bench.example.test:443');
    expect(connects.at(-1)?.auth).toMatch(/^Basic /);
  });

  it('不信任临时 CA 时按 TLS 校验失败归类，供兜底路径识别', async () => {
    const proxyFetch = createProxyFetch({ proxy: `http://127.0.0.1:${mitmPort}` });
    const error = await proxyFetch('https://bench.example.test/models').catch((caught: unknown) => caught);
    expect(isTlsFailure(error)).toBe(true);
  });
});
