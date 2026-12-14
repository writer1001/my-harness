/**
 * server.ts —— 面板的 HTTP 服务（node:http，零新依赖）
 *
 * 只绑 127.0.0.1（勿改 0.0.0.0——本机自用工具，暴露局域网无收益纯风险）。
 * 输出纪律不破：stdout 只有 main 打印的一行地址；写操作记 stderr。
 * 形态：读操作全部 GET+SSR；写操作 = 表单 POST（run/配置保存→303 重定向，无 JS 可用）
 * 或 JSON fetch（改名/删除等按钮，渐进增强）。运行任务是同步一轮（非流式）：
 * 请求会挂起至 agent 收敛，浏览器原生等待——这是"多次 prompt 替代命令行"的最小代价。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  applyGovernance, applyLiveConfig, cacheClear, cacheEntry, cacheRemoveOne, configView, docPreview, fileText, gateMessage,
  governancePreview, listProfiles, messageSegment, overviewStats, panelPath, profilesView, queryCache, queryFiles,
  queryInput, querySessions, removeArtifact, removeSession, renameSession, runTurn, saveConfig, serveFile, sessionMarkdown,
  timeline, todoRows, viewerOf, type PanelContext, type SessionSort,
} from './api.js';
import {
  cacheEntryPage, cachePage, capabilitiesPage, dashboardPage, errorPage, filesPage, fileViewPage, governancePage,
  helpPage, inputPage, sessionsPage, settingsPage, timelinePage, todoPage, withProfiles,
} from './views.js';
import { writeLine } from '../utils/logger.js';
import { aborted } from '../utils/abort.js';
import { isCacheKey } from '../implementations/cache/index.js';

export interface PanelHandle {
  readonly port: number;
  close(): Promise<void>;
}

/** 表单体上限：超限不再静默截断（长任务文本凭空缺一段比报错更难查）。 */
const MAX_BODY = 64 * 1024;

/** 回环主机名：面板只绑 127.0.0.1，Host 也必须落在回环。 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** 从 Host/URL 的 authority 段取主机名（去端口，拆 IPv6 方括号）。 */
function hostOf(authority: string): string {
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    return end === -1 ? authority : authority.slice(1, end);
  }
  const colon = authority.indexOf(':');
  return colon === -1 ? authority : authority.slice(0, colon);
}

/**
 * 来源校验。绑回环只挡住局域网，**挡不住本机浏览器**：任意网页都能对 127.0.0.1
 * 发跨源 POST（表单与简单请求不触发预检），把改名/删除/清缓存/跑任务当成自己的按钮；
 * DNS 重绑还能让外部域名的 Host 看起来合法。两道闸：
 * 1. Host 必须是回环名（挡重绑）；
 * 2. 写操作带 Origin/Referer 时主机必须是回环，且 `Sec-Fetch-Site` 不得为 cross-site。
 * 两者都不带的裸请求（curl / 测试）放行——浏览器发 POST 一定会带上此中之一。
 */
function rejectForeign(req: IncomingMessage): string | undefined {
  const host = req.headers.host;
  if (host !== undefined && !LOOPBACK_HOSTS.has(hostOf(host))) {return `Host 不是回环地址（${host}）`;}
  const method = req.method ?? 'GET';
  if (method === 'GET' || method === 'HEAD') {return undefined;}
  if (req.headers['sec-fetch-site'] === 'cross-site') {return 'Sec-Fetch-Site 为 cross-site';}
  const source = req.headers.origin ?? req.headers.referer;
  if (source === undefined) {return undefined;}
  const sep = source.indexOf('://');
  if (sep === -1) {return `来源不是绝对 URL（${source}）`;}
  const authority = source.slice(sep + 3).split('/')[0] ?? '';
  if (!LOOPBACK_HOSTS.has(hostOf(authority))) {return `来源不是回环地址（${source}）`;}
  return undefined;
}

/** 运行中的一轮：给前端显示耗时并提供取消入口（等价终端 Ctrl+C）。 */
interface RunningEntry {
  readonly startedAt: number;
  readonly label: string;
  readonly abort: AbortController;
}

/** 服务内可变态：配置保存后热替换 ctx；running 拦同会话双跑并暴露进度。 */
interface PanelState {
  ctx: PanelContext;
  readonly running: Map<string, RunningEntry>;
}

export function startPanel(ctx: PanelContext, port: number): Promise<PanelHandle> {
  const state: PanelState = { ctx, running: new Map() };
  const server = createServer((req, res) => {
    void route(state, req, res).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      writeLine(`panel 处理失败 ${req.url ?? ''} → ${reason}`);
      if (!res.headersSent) {res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });}
      res.end('内部错误');
    });
  });
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, '127.0.0.1', () => {
      const real = (server.address() as AddressInfo).port;
      resolvePromise({
        port: real,
        close: () => new Promise<void>((r) => {server.close(() => {r();});}),
      });
    });
  });
}

function pick(url: URL, name: string): string | undefined {
  const v = url.searchParams.get(name);
  return v !== null && v !== '' ? v : undefined;
}
function pickPage(url: URL): number | undefined {
  const n = Number.parseInt(url.searchParams.get('page') ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
function pickSort(url: URL): SessionSort | undefined {
  const s = url.searchParams.get('sort');
  return s === 'recent' || s === 'tokens' || s === 'turns' || s === 'calls' ? s : undefined;
}
function linkBuilder(url: URL): (p: number) => string {
  const params = new URLSearchParams(url.searchParams);
  params.delete('page');
  const base = params.toString();
  return (p: number) => `?${base === '' ? '' : `${base}&`}page=${p}`;
}

async function route(
  state: PanelState, req: IncomingMessage, res: ServerResponse,
): Promise<void> {
  const ctx = state.ctx;
  const running = state.running;
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const seg = url.pathname.split('/').filter((s) => s !== '');
  const method = req.method ?? 'GET';

  const deny = rejectForeign(req);
  if (deny !== undefined) {
    writeLine(`panel: 拒绝外来请求 ${method} ${url.pathname} → ${deny}`);
    return html(res, 403, errorPage(403, `来源被拒绝：${deny}`));
  }

  if (method === 'GET' && seg.length === 0) {
    const sort = pickSort(url);
    const [view, profiles] = await Promise.all([
      querySessions(ctx, {
        q: pick(url, 'q'), status: pick(url, 'status'), profile: pick(url, 'profile'), page: pickPage(url),
        ...(sort !== undefined ? { sort } : {}),
      }),
      listProfiles(ctx),
    ]);
    return html(res, 200, sessionsPage(view, {
      q: url.searchParams.get('q') ?? '', status: url.searchParams.get('status') ?? '',
      profile: url.searchParams.get('profile') ?? '', sort: sort ?? 'recent',
    }, profiles, ctx.config.profile, linkBuilder(url)));
  }
  if (method === 'GET' && url.pathname === '/dashboard') {
    const [stats, profiles] = await Promise.all([overviewStats(ctx), listProfiles(ctx)]);
    return html(res, 200, withProfiles(dashboardPage(stats), profiles, ctx.config.profile));
  }
  if (method === 'GET' && url.pathname === '/capabilities') {
    return html(res, 200, capabilitiesPage(await profilesView(ctx)));
  }
  if (method === 'GET' && url.pathname === '/help') {
    return html(res, 200, helpPage());
  }
  if (method === 'GET' && url.pathname === '/governance') {
    const keep = Number.parseInt(url.searchParams.get('keep') ?? '30', 10);
    const days = Number.isFinite(keep) && keep >= 0 ? keep : 30;
    const preview = await governancePreview(ctx, days);
    const done = url.searchParams.get('done');
    const removed = url.searchParams.get('removed');
    const executed = done !== null && removed !== null && /^\d+$/.test(removed)
      ? { scope: done, removed: Number(removed) } : undefined;
    return html(res, 200, governancePage(preview, days, executed));
  }
  if (method === 'POST' && url.pathname === '/api/governance') {
    const form = await readForm(req);
    const scope = form?.['scope'];
    if (scope !== 'traces' && scope !== 'orphans') {
      return html(res, 400, errorPage(400, '治理范围无效'));
    }
    const keep = Number.parseInt(form?.['keep'] ?? '30', 10);
    const days = Number.isFinite(keep) && keep >= 0 ? keep : 30;
    const removed = await applyGovernance(ctx, await governancePreview(ctx, days), scope);
    writeLine(`panel: governance ${scope} → 删除 ${removed} 个文件`);
    res.writeHead(303, { location: `/governance?keep=${days}&done=${encodeURIComponent(scope)}&removed=${removed}` });
    res.end();
    return;
  }
  if (method === 'GET' && seg[0] === 'api' && seg[1] === 's' && seg[3] === 'export') {
    const md = await sessionMarkdown(ctx, decodeURIComponent(seg[2] ?? ''));
    if (md === undefined) {return html(res, 404, errorPage(404, '会话不存在'));}
    res.writeHead(200, {
      'content-type': 'text/markdown; charset=utf-8',
      'content-disposition': `attachment; filename="${encodeURIComponent(decodeURIComponent(seg[2] ?? '') + '.md')}"`,
    });
    res.end(md);
    return;
  }
  if (method === 'POST' && url.pathname === '/api/run') {
    const form = await readForm(req);
    if (form === undefined) {return html(res, 413, errorPage(413, '任务内容过大（>64KB），长文本请走命令行 dsh prompt'));}
    const text = (form['text'] ?? '').trim();
    if (text === '') {return html(res, 400, errorPage(400, '任务内容不能为空'));}
    const sessionId = form['sessionId'] !== undefined && form['sessionId'] !== '' ? form['sessionId'] : undefined;
    const profile = form['profile'];
    const label = sessionId ?? `新会话/${profile ?? ctx.config.profile}`;
    // runKey 由表单在提交时算出：新会话随下拉的角色变，续跑则是会话 id。
    const fromForm = form['runKey'];
    const key = fromForm !== undefined && fromForm !== '' && fromForm !== '__NEW__'
      ? fromForm : sessionId ?? `new:${profile ?? ctx.config.profile}`;
    if (running.has(key)) {return html(res, 409, errorPage(409, '该会话正在运行另一轮任务，请等待其结束'));}
    // 客户端断开（关页/停转）→ 取消当轮：模型调用与配合的工具随即中断，trace 落已完成的
    // 消息增量——历史不留"半轮"，只有"到此为止"。取消按钮与断线共用同一个信号。
    const runAbort = new AbortController();
    running.set(key, { startedAt: Date.now(), label, abort: runAbort });
    writeLine(`panel: run 开始（${label}）`);
    const start = Date.now();
    const onClose = (): void => { if (!res.writableFinished) {runAbort.abort();} };
    res.once('close', onClose);
    try {
      const { outcome } = await runTurn(ctx, { text, ...(sessionId !== undefined ? { sessionId } : {}), ...(profile !== undefined && profile !== '' ? { profile } : {}) }, runAbort.signal);
      const secs = ((Date.now() - start) / 1000).toFixed(1);
      if (aborted(runAbort.signal)) {
        writeLine(`panel: run 已取消（${secs}s，客户端断开）`);
        return; // 回应方已不在，不再写任何字节
      }
      if (!outcome.ok) {
        writeLine(`panel: run 失败（${secs}s）→ ${outcome.error}`);
        return html(res, 500, errorPage(500, `运行失败：${outcome.error}`));
      }
      writeLine(`panel: run 完成（${secs}s）→ ${outcome.sessionId}`);
      res.writeHead(303, { location: `/s/${encodeURIComponent(outcome.sessionId)}` });
      res.end();
      return;
    } finally {
      res.removeListener('close', onClose);
      running.delete(key);
    }
  }
  if (method === 'GET' && url.pathname === '/api/runs') {
    const now = Date.now();
    const runs = [...running.entries()].map(([key, entry]) => ({
      key, label: entry.label, seconds: Math.round((now - entry.startedAt) / 1000),
    }));
    return json(res, 200, { runs });
  }
  if (method === 'POST' && url.pathname === '/api/runs/cancel') {
    const body = await readJson(req);
    const key = typeof body?.['key'] === 'string' ? body['key'] : '';
    const entry = running.get(key);
    if (entry === undefined) {return json(res, 200, { ok: false });}
    entry.abort.abort();
    writeLine(`panel: run 取消（${entry.label}）`);
    return json(res, 200, { ok: true });
  }
  if (method === 'GET' && seg[0] === 's' && seg[1] !== undefined && seg.length === 2) {
    const t = await timeline(ctx, decodeURIComponent(seg[1]));
    return t === null ? html(res, 404, errorPage(404, '会话不存在')) : html(res, 200, timelinePage(t));
  }
  if (method === 'GET' && seg[0] === 'api' && seg[1] === 's' && seg[3] === 'm') {
    const index = Number.parseInt(seg[4] ?? '', 10);
    const head = Number.parseInt(url.searchParams.get('head') ?? '0', 10);
    if (!Number.isFinite(index) || index < 0) {return json(res, 400, { error: 'bad index' });}
    const part = await messageSegment(ctx, decodeURIComponent(seg[2] ?? ''), index, Number.isFinite(head) ? head : 0);
    return part === null ? json(res, 404, { error: 'not found' }) : json(res, 200, part);
  }
  if (method === 'POST' && seg[0] === 'api' && seg[1] === 's' && (seg[3] === 'rename' || seg[3] === 'remove')) {
    const sid = decodeURIComponent(seg[2] ?? '');
    if (seg[3] === 'rename') {
      const body = await readJson(req);
      const title = typeof body?.['title'] === 'string' ? body['title'] : '';
      const r = await renameSession(ctx, sid, title);
      writeLine(`panel: rename ${sid} → ${r.ok ? title : '(拒绝)'}`);
      return json(res, r.ok ? 200 : 400, r);
    }
    const r = await removeSession(ctx, sid);
    writeLine(`panel: remove ${sid} → ${r.ok ? 'ok' : r.error}`);
    return json(res, r.ok ? 200 : 404, r);
  }
  if (method === 'GET' && seg[0] === 'api' && seg[1] === 'file') {
    return serveFile(ctx, url.searchParams.get('p') ?? '', req.headers.range ?? undefined,
      (status, headers, body) => {res.writeHead(status, headers); body.pipe(res);});
  }
  if (method === 'GET' && seg[0] === 'files') {
    const view = await queryFiles(ctx, {
      q: pick(url, 'q'), job: pick(url, 'job'), kind: pick(url, 'kind'),
      session: pick(url, 'session'), page: pickPage(url),
    });
    return html(res, 200, filesPage(view, {
      q: url.searchParams.get('q') ?? '', job: url.searchParams.get('job') ?? '', kind: url.searchParams.get('kind') ?? '',
    }, linkBuilder(url)));
  }
  if (method === 'POST' && url.pathname === '/api/files/remove') {
    const body = await readJson(req);
    const path = typeof body?.['path'] === 'string' ? body['path'] : '';
    const r = await removeArtifact(ctx, path);
    writeLine(`panel: file remove ${path} → ${r.ok ? 'ok' : r.error}`);
    return json(res, r.ok ? 200 : 400, r);
  }
  if (method === 'GET' && seg[0] === 'view') {
    return viewFile(ctx, url.searchParams.get('p') ?? '', res);
  }
  if (method === 'GET' && seg[0] === 'input') {
    return html(res, 200, inputPage(await queryInput(ctx)));
  }
  if (method === 'GET' && seg[0] === 'cache' && seg.length === 1) {
    const view = await queryCache(ctx, { q: pick(url, 'q'), since: pick(url, 'since'), page: pickPage(url) });
    return html(res, 200, cachePage(view, ctx.cache.dir, {
      q: url.searchParams.get('q') ?? '', since: url.searchParams.get('since') ?? '',
    }, linkBuilder(url), { maxEntries: ctx.cache.maxEntries, maxBytes: ctx.cache.maxBytes }));
  }
  if (method === 'GET' && seg[0] === 'settings') {
    const [view, profiles] = await Promise.all([configView(ctx), listProfiles(ctx)]);
    return html(res, 200, settingsPage(view, profiles, url.searchParams.get('saved') === '1'));
  }
  if (method === 'POST' && url.pathname === '/api/config') {
    const form = await readForm(req);
    if (form === undefined) {return html(res, 413, errorPage(413, '表单过大（>64KB）'));}
    const r = await saveConfig(ctx, form);
    if (!r.ok) {return html(res, 400, errorPage(400, `保存失败：${r.error}`));}
    // 运行态热同步：defaults/trace/crawl/cache/profile 立即生效；dir 类改路径重启生效（UI 已标注）。
    state.ctx = applyLiveConfig(ctx, r.patched);
    writeLine(`panel: config 更新 → ${r.patched.map((p) => p.path).join(', ')}`);
    res.writeHead(303, { location: '/settings?saved=1' });
    res.end();
    return;
  }
  if (method === 'GET' && seg[0] === 'cache' && seg[1] === 'k' && seg[2] !== undefined) {
    const key = decodeURIComponent(seg[2]);
    if (!isCacheKey(key)) {return html(res, 400, errorPage(400, '非法缓存键'));}
    const entry = await cacheEntry(ctx, key);
    return entry === undefined ? html(res, 404, errorPage(404, '条目不存在')) : html(res, 200, cacheEntryPage(key, entry));
  }
  if (method === 'POST' && url.pathname === '/api/cache/clear') {
    const removed = await cacheClear(ctx);
    writeLine(`panel: cache clear → 删除 ${removed} 条`);
    return json(res, 200, { ok: true, removed });
  }
  if (method === 'POST' && url.pathname === '/api/cache/del') {
    const body = await readJson(req);
    const key = typeof body?.['key'] === 'string' ? body['key'] : '';
    const removed = isCacheKey(key) && await cacheRemoveOne(ctx, key);
    writeLine(`panel: cache del ${key.slice(0, 8)}… → ${removed ? 'ok' : 'noop'}`);
    return json(res, 200, { ok: removed });
  }
  if (method === 'GET' && seg[0] === 'todo') {
    return html(res, 200, todoPage(await todoRows(ctx)));
  }
  if (method === 'GET' && url.pathname === '/favicon.ico') {
    res.writeHead(204); res.end(); return;
  }
  return html(res, 404, errorPage(404, '没有这个页面'));
}

async function viewFile(ctx: PanelContext, p: string, res: ServerResponse): Promise<void> {
  if (p === '') {return html(res, 400, errorPage(400, '缺少路径参数'));}
  const gate = panelPath(ctx, p);
  if (!gate.ok) {return html(res, 403, errorPage(403, gateMessage(gate.reason)));}
  const viewer = viewerOf(p);
  if (viewer === 'image' || viewer === 'audio' || viewer === 'video' || viewer === 'pdf') {
    return html(res, 200, fileViewPage(p, viewer));
  }
  if (viewer === 'docx') {
    const d = await docPreview(ctx, p);
    return html(res, 200, fileViewPage(p, 'docx', { kind: 'text', text: d.text }));
  }
  if (viewer === 'text') {
    const t = await fileText(ctx, p);
    if (!t.ok) {
      // 三种拒绝要说清是哪一种：把"文件太大"报成"不存在"，用户会去找一个确实存在的文件。
      const [status, message] = t.reason === 'forbidden'
        ? [403, '该文件不在面板白名单目录内'] as const
        : t.reason === 'toolong'
          ? [413, '文件过大，不在面板内预览（请用命令行查看）'] as const
          : [404, '文件不存在'] as const;
      return html(res, status, errorPage(status, message));
    }
    return html(res, 200, fileViewPage(p, 'text', t));
  }
  return html(res, 200, fileViewPage(p, 'other'));
}

/** 成功页与错误页同一形状，只差状态码：合成一个函数，避免两处响应头各自漂移。 */
function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

/** urlencoded 表单体（run/config 用；64KB 上限，超限报 undefined 交路由成 413）。 */
async function readForm(req: IncomingMessage): Promise<Record<string, string> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > MAX_BODY) {return undefined;}
    chunks.push(buf);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString('utf8'))) {out[k] = v;}
  return out;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > MAX_BODY) {return undefined;}
    chunks.push(buf);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined;
  } catch {return undefined;}
}
