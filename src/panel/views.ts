/**
 * views.ts —— 面板的 HTML 模板（服务端渲染，内联 CSS/JS）
 *
 * 无框架无构建：数据装配全在 api/server，浏览器 JS 只做渐进增强
 * （懒加载、圆点轨道、按钮美化与状态提示）；关掉 JS 页面仍是完整可用的
 * 表格与表单——筛选/翻页/运行任务全是朴素 GET/POST，303 重定向驱动。
 * 配色即 logger 调色板语义的网页投影（teal=锚点、sky=工具名、orchid=元信息、slate=注脚，
 * amber/rose 只留给警告与失败）；主题定死深色，不做浅色适配、不跟随系统外观。
 * 版式对齐 DeepSeek：用户右气泡、工具药丸、右缘圆点导航。
 */
import { cacheHitText, cacheWriteText, formatBytes, formatTokens } from '../utils/format.js';
import { contextReviewRows } from '../observability/context-review.js';
import { safeHref } from './sanitize.js';
import type { CacheRow, ConfigView, FileRow, InputFileRow, Paged, SessionSummary, Timeline, TimelineItem, ToolPill } from './api.js';

export function esc(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {return iso;}
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const NAV = [
  ['sessions', '会话', '/'],
  ['files', '产物', '/files'],
  ['inputs', '素材', '/input'],
  ['cache', '缓存', '/cache'],
  ['todo', 'todo', '/todo'],
  ['settings', '设置', '/settings'],
] as const;

/**
 * 页面 CSP：面板样式与脚本都是单文件内联（无构建哲学），因此 script/style 必须开
 * 'unsafe-inline'；其余一律同源——外部资源进不来，注入成功的脚本也送不出去。
 * form-action 'self' 防表单被改向外部；base-uri 'none' 防 <base> 劫持相对链接。
 */
const CSP = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  "img-src 'self' data:", "media-src 'self'", "frame-src 'self'", "connect-src 'self'",
  "form-action 'self'", "base-uri 'none'", "object-src 'none'",
].join('; ');

export function layout(title: string, active: string, body: string, opts: { wide?: boolean } = {}): string {
  const nav = NAV.map(([key, label, href]) =>
    `<a class="${key === active ? 'on' : ''}" href="${href}">${label}</a>`).join('');
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · dsh</title>
<style>${CSS}</style></head><body>
<header><div class="wrap ${opts.wide === true ? 'wide' : ''}"><span class="brand">dsh</span><nav>${nav}</nav></div></header>
<main class="wrap ${opts.wide === true ? 'wide' : ''}">${body}</main></body></html>`;
}

const CSS = `
/* 主题定死深色（不跟随系统浅色）：使用与验收场景都在暗底。
   变量与终端调色板同名同值——teal/sky/orchid/green 与注脚 mut 为常设冷色，
   amber/rose 只出现在警告与失败的状态点上。 */
:root{--bg:#16181d;--fg:#dde1e7;--mut:#a6b8d4;--line:#2a2e36;--card:#1e2127;--pill:#23262d;
--teal:#45e0d3;--sky:#7cc7ff;--orchid:#c0a8ff;--green:#7ee787;--amber:#fbc860;--rose:#ff8d8d;
--user:#1d3a5f;--userfg:#bcd7f5}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.65 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:760px;margin:0 auto;padding:0 20px}
.wide{max-width:1080px}
header{border-bottom:1px solid var(--line);margin-bottom:24px}
/* 不写死高度：小窗里导航换行也不顶穿 header */
header .wrap{display:flex;align-items:center;gap:10px 24px;min-height:52px;padding:8px 20px;flex-wrap:wrap}
.brand{color:var(--teal);font-weight:700;letter-spacing:.5px}
nav{display:flex;gap:14px;flex-wrap:wrap}
nav a{color:var(--mut);text-decoration:none;padding:4px 2px;border-bottom:2px solid transparent}
nav a.on{color:var(--fg);border-bottom-color:var(--teal)}
nav a:hover{color:var(--fg)}
h1{font-size:20px;margin:0 0 4px}
h2{font-size:16px;margin:26px 0 8px}
.mut{color:var(--mut)} .small{font-size:12.5px}
/* 窄窗里宽表靠横向滚动而不撑破版面 */
.scrollx{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--mut);font-weight:500;font-size:12.5px}
tr:hover td{background:var(--card)}
a{color:var(--teal)}
.status{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
.s-stop{background:var(--green)} .s-max_turns{background:var(--amber)} .s-error{background:var(--rose)} .s-{background:var(--mut)}
/* 取消是用户意志不是事故：注脚色，不入警报谱 */
.s-cancelled{background:var(--mut)}
/* 缓存新鲜度只借圆点的形状，不借会话状态的色：s-max_turns 是琥珀，而暖色在本仓只留给警告——
   "条目已过期"下次请求会再验证，是一个事实而不是需要人看的东西。 */
.dot-fresh{background:var(--green)} .dot-stale{background:var(--mut)}
.toolbar{display:flex;gap:8px;align-items:center;margin:14px 0 22px;flex-wrap:wrap}
button{background:var(--pill);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:5px 12px;font-size:13px;cursor:pointer}
button:hover{border-color:var(--teal)}
button.danger:hover{border-color:var(--rose);color:var(--rose)}
button.ico{background:none;border:none;padding:2px 7px;font-size:14px;color:var(--mut)}
button.ico:hover{color:var(--rose);border:none}
form.filter{display:flex;gap:8px;align-items:center;margin:14px 0;flex-wrap:wrap}
form.filter input[type=search]{background:var(--card);border:1px solid var(--line);border-radius:8px;color:var(--fg);padding:7px 12px;width:220px;font-size:14px}
select,input[type=number],input[type=text]{background:var(--card);border:1px solid var(--line);border-radius:8px;color:var(--fg);padding:7px 8px;font-size:13px}
form.runform{display:flex;gap:10px;align-items:stretch;margin:16px 0;padding:14px;border:1px solid var(--line);border-radius:12px;background:var(--card)}
form.runform textarea{flex:1;background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:9px 12px;font:inherit;resize:vertical}
form.runform button{align-self:flex-end}
.pager{display:flex;gap:10px;align-items:center;margin:16px 0;font-size:13px}
.pager a{text-decoration:none;padding:4px 10px;border:1px solid var(--line);border-radius:8px}
.pager a:hover{border-color:var(--teal)}
.pager .now{color:var(--teal);border-color:var(--teal)}
.runhead{margin:26px 0 12px;color:var(--mut);font-size:12.5px;border-bottom:1px dashed var(--line);padding-bottom:6px}
.msg{margin:14px 0;min-width:0}
.msg.user{display:flex;justify-content:flex-end}
.bubble{background:var(--user);color:var(--userfg);border-radius:14px 14px 4px 14px;padding:9px 14px;max-width:78%;white-space:pre-wrap;overflow-wrap:break-word}
.md{overflow-wrap:break-word;min-width:0}
.md pre{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;overflow-x:auto}
.md code{font-family:ui-monospace,Consolas,monospace}
.md table{margin:8px 0} .md blockquote{border-left:3px solid var(--mut);margin:8px 0;padding:2px 12px;color:var(--mut)}
.md img{max-width:100%}
.pill{background:var(--pill);border:1px solid var(--line);border-radius:12px;margin:8px 0;overflow:hidden}
.pillhead{padding:7px 12px;font-size:13px;cursor:pointer;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.pillhead b{font-weight:600;color:var(--sky)}
.plabel{color:var(--fg)} .pbytes{color:var(--mut);font-size:12px}
.folded{color:var(--orchid);font-size:11.5px;border:1px solid var(--orchid);border-radius:4px;padding:0 4px}
.pillbody{display:none;border-top:1px dashed var(--line);padding:8px 12px}
.pill.open .pillbody,.pill .open-note{display:block}
.pillbody pre{margin:0;white-space:pre-wrap;overflow-wrap:break-word;font:12.5px/1.55 ui-monospace,Consolas,monospace;max-height:480px;overflow-y:auto;color:var(--fg)}
.ph{color:var(--mut);font-size:12.5px}
hr.compact{border:none;border-top:2px dashed var(--orchid);margin:26px 0;position:relative}
.compactbox{background:var(--card);border-radius:10px;padding:8px 14px;font-size:13px;margin:10px 0}
/* 时间线两列 grid：圆点轨道**占布局位**而非浮层——小窗不隐藏、也不压在正文上。
   minmax(0,1fr) 防长 URL 撑宽整列（否则窄窗横向溢出）。*/
.tl{display:grid;grid-template-columns:minmax(0,1fr) 18px;gap:14px;align-items:start}
.rail{position:sticky;top:16px;align-self:start;display:flex;flex-direction:column;gap:10px;z-index:5}
.rail a{position:relative;width:9px;height:9px;border-radius:50%;background:var(--line);display:block;flex:none}
.rail a:hover,.rail a.on{background:var(--teal)}
.rail a:hover::after{content:attr(data-tip);position:absolute;right:16px;top:50%;transform:translateY(-50%);
background:var(--card);border:1px solid var(--line);color:var(--fg);padding:5px 9px;border-radius:8px;
white-space:nowrap;max-width:min(320px,45vw);overflow:hidden;text-overflow:ellipsis;font-size:12.5px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 14px}
.badge{font-size:11.5px;border-radius:4px;padding:0 5px;border:1px solid var(--mut);color:var(--mut)}
.badge.k{color:var(--teal);border-color:var(--teal)}
.sub{display:block;color:var(--mut);font-size:11.5px;margin-top:2px}
/* 查看页容器：自定义元素默认 inline，必须显式成块；媒体宽度受布局限（窄窗不撑破）*/
viewer{display:block;min-width:0}
viewer img{max-width:100%;height:auto}
viewer audio,viewer video{width:100%;max-width:100%}
viewer iframe{display:block;width:100%;height:70vh;border:1px solid var(--line);border-radius:10px;background:#000}
viewer pre{white-space:pre-wrap;overflow-wrap:break-word;font:13px/1.6 ui-monospace,Consolas,monospace}
.settings{display:flex;gap:14px;align-items:flex-end;flex-wrap:wrap;margin:14px 0;padding:14px;border:1px solid var(--line);border-radius:12px}
.settings label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--mut)}
.settings input{width:92px}
.settings .ck{flex-direction:row;align-items:center;color:var(--fg);font-size:13px}
/* 窄窗收松：内边距/字号逐级递减（只给正文腾地方，不断轨道）*/
@media(max-width:700px){.wrap{padding:0 12px}body{font-size:14px}h1{font-size:18px}}
@media(max-width:520px){.tl{gap:10px}.bubble{max-width:92%}}
`;

/** 通用 GET 筛选表单：select 与搜索框；无 JS 时点"筛选"提交。 */
function filterForm(q: string, selects: Array<[name: string, label: string, options: Array<[value: string, text: string]>, current: string]>, placeholder = '标题关键词…'): string {
  const fields = selects.map(([name, label, options, current]) => {
    const opts = [`<option value="">${label}：全部</option>`,
      ...options.map(([v, text]) => `<option value="${esc(v)}" ${v === current ? 'selected' : ''}>${esc(text)}</option>`)].join('');
    return `<select name="${name}">${opts}</select>`;
  }).join('');
  return `<form method="get" class="filter">${fields}
<input type="search" name="q" placeholder="${esc(placeholder)}" value="${esc(q)}"><button>筛选</button></form>`;
}

function pager(view: { page: number; pages: number; total: number }, link: (p: number) => string): string {
  if (view.pages <= 1) {return `<p class="mut small">共 ${view.total} 条。</p>`;}
  const btn = (p: number, text: string, disabled = false): string =>
    disabled ? `<span class="mut">‹${text}›</span>` : `<a href="${link(p)}">${text}</a>`;
  return `<div class="pager">${btn(view.page - 1, '上一页', view.page <= 1)}
<span class="mut small">第 ${view.page} / ${view.pages} 页 · 共 ${view.total} 条</span>
${btn(view.page + 1, '下一页', view.page >= view.pages)}</div>`;
}

/** 会话列表页：筛选（状态恒列三项 + 预设来自 facets）+ 新任务运行表单。 */
export function sessionsPage(
  view: Paged<SessionSummary>, f: { q: string; status: string; profile: string },
  profiles: readonly string[], defaultProfile: string, link: (p: number) => string,
): string {
  const statusOptions: Array<[string, string]> = [
    ['stop', '✓ 收敛'], ['max_turns', '⚠ 轮次上限'], ['error', '✗ 失败'], ['cancelled', '⊘ 已取消'],
  ];
  const facets = view.facets ?? {};
  const rows = view.rows.map((s) => {
    const u = s.usage;
    // 子任务标记：不是警报也不是状态，用注脚色，并指回派出它的会话。
    const sub = s.parentSession !== undefined
      ? ` <a class="mut small" href="/s/${encodeURIComponent(s.parentSession)}" title="子代理会话，由该会话派出">↳ 子任务</a>`
      : '';
    return `<tr><td><a href="/s/${encodeURIComponent(s.sessionId)}">${esc(s.title)}</a>${sub}</td>
<td class="mut small">${esc(s.profile)}</td>
<td><span class="status s-${esc(s.status)}"></span></td>
<td>${s.runs}</td>
<td class="mut small">${u !== undefined ? `↑${formatTokens(u.promptTokens)} ↓${formatTokens(u.completionTokens)}` : ''}</td>
<td class="mut small">${fmtTime(s.modifiedAt)}</td></tr>`;
  }).join('');
  const table = view.rows.length === 0
    ? '<p class="mut">没有匹配的会话。</p>'
    : `<div class="scrollx"><table><thead><tr><th>标题</th><th>预设</th><th>状态</th><th>对话次数</th><th>token</th><th>最后活跃</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  const runForm = `<h2>新任务</h2>
<form method="post" action="/api/run" class="runform">
<select name="profile" title="角色预设">${profiles.map((p) => `<option ${p === defaultProfile ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select>
<textarea name="text" rows="2" placeholder="任务内容——提交后同步执行（非流式，视工具数可能耗时数分钟），完成自动跳入会话。" required></textarea>
<button>运行</button></form>`;
  return layout('会话', 'sessions', `${runForm}
${filterForm(f.q, [['status', '状态', statusOptions, f.status], ['profile', '预设', [...new Set(facets.profiles ?? [])].map((p) => [p, p]), f.profile]])}
${table}${pager(view, link)}${SCRIPT}`);
}

/** 时间线页：底部追加"下一轮任务"表单（continue 的网页等价）。 */
export function timelinePage(t: Timeline): string {
  const railItems: string[] = [];
  const bodies = t.items.map((item) => renderItem(t.sessionId, item, railItems));
  const rail = `<div class="rail">${railItems.join('')}</div>`;
  const toolbar = `<div class="toolbar">
<h1 id="title">${esc(t.title)}</h1>
<button data-act="rename" data-id="${esc(t.sessionId)}" data-now="${esc(t.title)}">改名</button>
<button class="danger" data-act="remove" data-id="${esc(t.sessionId)}">删除</button>
<button data-act="copy" data-cmd="dsh continue ${esc(t.sessionId)}">复制 continue 命令</button>
<span class="mut small" id="flash"></span></div>`;
  const runForm = `<form method="post" action="/api/run" class="runform">
<input type="hidden" name="sessionId" value="${esc(t.sessionId)}">
<textarea name="text" rows="2" placeholder="下一轮任务——本页续跑（等价 dsh continue 后提问）。" required></textarea>
<button>运行</button></form>`;
  return layout(t.title, 'sessions', `<div class="tl"><div>${toolbar}${contextReviewBox(t.review)}${bodies.join('')}${runForm}</div>${rail}</div>${SCRIPT}`);
}

/** 上下文体检折叠块：标签与值直接取 observability 的 rows，与 `dsh trace review` 一字不差。 */
function contextReviewBox(review: Timeline['review']): string {
  const rows = contextReviewRows(review).map(([label, value]) =>
    `<tr><th>${esc(label)}</th><td class="mut small">${esc(value)}</td></tr>`).join('');
  return `<details class="compactbox"><summary class="mut">上下文体检 · 离线指标</summary>`
    + `<div class="scrollx"><table><tbody>${rows}</tbody></table></div></details>`;
}

function renderItem(sid: string, item: TimelineItem, rail: string[]): string {
  switch (item.kind) {
    case 'run-head': {
      const u = item.usage;
      const hit = cacheHitText(u);
      const written = cacheWriteText(u);
      return `<div class="runhead">${fmtTime(item.startedAt)} · ${item.turns} 轮 · 工具 ${item.toolCalls} 次`
        + (u !== undefined ? ` · ↑${formatTokens(u.promptTokens)} ↓${formatTokens(u.completionTokens)}` : '')
        + (hit !== undefined ? ` · ${esc(hit)}` : '')
        + (written !== undefined ? ` · ${esc(written)}` : '')
        + ` · <span class="status s-${esc(item.finishReason)}"></span>${esc(item.finishReason)}</div>`;
    }
    case 'user': {
      const tip = item.text.replace(/\s+/g, ' ').slice(0, 46);
      rail.push(`<a href="#q${item.index}" data-tip="${esc(tip)}"></a>`);
      return `<div class="msg user" id="q${item.index}"><div class="bubble">${esc(item.text)}</div></div>`;
    }
    case 'assistant': {
      const pills = item.pills.map((p) => renderPill(sid, p)).join('');
      return `<div class="msg bot">${item.html !== undefined ? `<div class="md">${item.html}</div>` : ''}${pills}</div>`;
    }
    case 'compact':
      return `<hr class="compact"><details class="compactbox"><summary class="mut">上下文压缩 · 保留最近 ${item.keepRecent} 条</summary><div>${esc(item.summary)}</div></details>`;
    case 'fold-note':
      return `<div class="pill"><div class="pillhead"><b>${esc(item.label)}</b><span class="pbytes">${formatBytes(item.bytes)}</span></div>
<div class="pillbody open-note"><pre class="ph">孤儿结果，片段：${esc(item.text)}…</pre></div></div>`;
    default: {
      // 穷尽断言：AGENTS 约定判别联合的 switch 要以 default/assert 收尾。tsconfig 没开
      // noImplicitReturns，漏写分支不会报错，函数在那条路径上隐式返回 undefined，
      // 拼进页面就是字面 "undefined"，且这条 item 也不进圆点轨道（rail 是副作用）。
      // 拿 never 接住，新增 TimelineItem.kind 而忘写分支时编译期就错。
      const unexpected: never = item;
      return `<div class="mut small">未知条目：${esc(String(unexpected))}</div>`;
    }
  }
}

function renderPill(sid: string, p: ToolPill): string {
  if (p.toolIndex < 0) {
    return `<div class="pill"><div class="pillhead"><b>${esc(p.name)}</b><span class="plabel">${esc(p.label)}</span><span class="pbytes">无结果记录</span></div></div>`;
  }
  const base = `/api/s/${encodeURIComponent(sid)}/m/${p.toolIndex}`;
  return `<div class="pill"><div class="pillhead"><b>${esc(p.name)}</b><span class="plabel">${esc(p.label)}</span>`
    + `<span class="pbytes" data-bytes="${p.bytes}">${p.bytes > 0 ? formatBytes(p.bytes) : ''}</span>`
    + (p.folded ? '<span class="folded">窗口中已折叠</span>' : '') + '</div>'
    + `<div class="pillbody"><div class="tool-slot" data-head="${base}?head=2048" data-full="${base}">`
    + '<span class="ph">结果将在滚动到此加载…</span><pre hidden></pre></div>'
    + '<button class="more" hidden>展开全文</button></div></div>';
}

/** 产物页：按目录布局（job → kind）分组；只列在盘文件；来源=产生会话。 */
export function filesPage(
  view: Paged<FileRow>, f: { q: string; job: string; kind: string }, link: (p: number) => string,
): string {
  const facets = view.facets ?? {};
  const bar = filterForm(f.q, [
    ['job', '任务', (facets.jobs ?? []).map((j) => [j, j]), f.job],
    ['kind', '类型', (facets.kinds ?? []).map((k) => [k, k]), f.kind],
  ], '路径/URL 关键词…');
  const KIND_ORDER = ['docs', 'images', 'audio', 'video', 'data', 'archives', 'text', 'code', 'other'];
  const groups = new Map<string, Map<string, FileRow[]>>();
  for (const row of view.rows) {
    const job = row.job ?? '';
    const kinds = groups.get(job) ?? new Map();
    const list = kinds.get(row.kind) ?? [];
    list.push(row); kinds.set(row.kind, list); groups.set(job, kinds);
  }
  const kindBlocks = (kinds: Map<string, FileRow[]>): string => [...kinds.entries()]
    .sort((a, b) => KIND_ORDER.indexOf(a[0]) - KIND_ORDER.indexOf(b[0]))
    .map(([kind, list]) => `<h2><span class="badge k">${esc(kind)}</span> <span class="mut small">${list.length} 项 · ${formatBytes(list.reduce((n, r) => n + r.bytes, 0))}</span></h2>
<div class="scrollx"><table><thead><tr><th>产物</th><th>体量</th><th>来源会话</th><th>时间</th><th></th></tr></thead><tbody>
${list.map((r) => `<tr><td><a href="/view?p=${encodeURIComponent(r.path)}">${esc(r.path)}</a>${sourceLink(r.url)}</td>
<td class="mut">${formatBytes(r.bytes)}</td>
<td class="small">${r.session !== undefined
  ? `<a href="/s/${encodeURIComponent(r.session)}">${esc(r.sessionTitle ?? r.session.slice(0, 8))}</a>`
  : '<span class="mut">—</span>'}</td>
<td class="mut small">${fmtTime(r.at)}</td>
<td><button class="ico" data-act="del-file" data-p="${esc(r.path)}" title="删除文件本体（账本行保留，下次列表不再出现）">🗑</button></td></tr>`).join('')}
</tbody></table></div>`).join('');
  // 有 job 的给节标题；无 job（零散）直接接组——任务筛选已能区分，不再多写一行“（零散）”。
  const sections = [...groups.entries()].map(([job, kinds]) => job === ''
    ? kindBlocks(kinds)
    : `<h2 style="border-bottom:1px solid var(--line);padding-bottom:4px">${esc(job)}</h2>${kindBlocks(kinds)}`).join('');
  return layout('产物', 'files', `<p class="mut small">账本 output/manifest.jsonl；只列在盘文件，按目录布局分组。</p>
${bar}${sections || '<p class="mut">没有匹配的产物。</p>'}${pager(view, link)}${SCRIPT}`);
}

/** 源链接：账本里的 url 是模型传入的值，`javascript:` 一类伪协议不得成为可点的 href。 */
function sourceLink(url: string): string {
  const href = safeHref(url);
  return href !== undefined ? `<span class="sub"><a href="${esc(href)}" rel="noopener">源URL</a></span>` : '';
}

/** 缓存页：时间点筛选 + 行级删除（设置在 /settings）。 */
export function cachePage(
  view: Paged<CacheRow>, dir: string, f: { q: string; since: string }, link: (p: number) => string,
): string {
  const trs = view.rows.map((r) => `<tr><td><a href="/cache/k/${encodeURIComponent(r.key)}">${esc(r.label)}</a></td>
<td class="mut">${formatBytes(r.bytes)}</td>
<td><span class="status ${r.fresh ? 'dot-fresh' : 'dot-stale'}"></span>${r.fresh ? '新鲜' : '过期'}</td>
<td class="mut small">${fmtTime(new Date(r.storedAt).toISOString())}</td>
<td class="mut small">${fmtTime(new Date(r.expiresAt).toISOString())}</td>
<td><button class="ico" data-act="del-cache" data-key="${esc(r.key)}" title="删除此条缓存">✕</button></td></tr>`).join('');
  return layout('缓存', 'cache', `<p class="mut small">${view.total} 条 · 目录 ${esc(dir)}
<button data-act="clear-cache">清空全部</button> · 参数在 <a href="/settings">设置</a> <span class="mut small" id="flash"></span></p>
${filterForm(f.q, [['since', '写入时间', [['1h', '1 小时内'], ['6h', '6 小时内'], ['24h', '24 小时内'], ['7d', '7 天内']], f.since]], 'URL/查询词…')}
<div class="scrollx"><table><thead><tr><th>标签（URL/查询）</th><th>体量</th><th>新鲜度</th><th>写入</th><th>过期</th><th></th></tr></thead><tbody>${trs || '<tr><td colspan="6" class="mut">无匹配条目</td></tr>'}</tbody></table></div>${pager(view, link)}${SCRIPT}`);
}

/** 设置页：config.json 全字段的展示与局部回写。 */
export function settingsPage(view: ConfigView, profiles: readonly string[], saved: boolean): string {
  const num = (name: string, label: string, value: number, attrs: string): string =>
    `<label>${esc(label)}<input type="number" name="${name}" value="${value}" ${attrs}></label>`;
  const sel = (name: string, label: string, options: Array<[string, string]>, current: string): string =>
    `<label>${esc(label)}<select name="${name}">${options.map(([v, text]) =>
      `<option value="${esc(v)}" ${v === current ? 'selected' : ''}>${esc(text)}</option>`).join('')}</select></label>`;
  const txt = (name: string, label: string, value: string, placeholder: string): string =>
    `<label>${esc(label)}<input type="text" name="${name}" value="${esc(value)}" placeholder="${esc(placeholder)}"></label>`;
  const provRows = view.providers.map((p) => `<tr><td>${esc(p.type)}</td><td class="mut small">${esc(p.baseUrl)}</td>
<td>${esc(p.model)}</td><td class="mut small">${esc(p.keyMask)}</td>
<td>${p.vision ? '<span class="badge k">vision</span>' : '<span class="mut small">文本</span>'}</td>
<td>${p.tools ? '<span class="badge k">原生工具</span>' : '<span class="mut small">文本协议</span>'}</td></tr>`).join('');
  return layout('设置', 'settings', `<h1>配置（config.json）</h1>
<p class="mut small">保存 = jsonc 局部回写：注释、键序与未触字段（含密钥）逐字节不动。
${saved ? '<span class="badge k">已保存</span>' : ''}</p>

<h2>LLM Providers <span class="mut small" style="font-weight:400">（只读；增删改与密钥请编 config.json）</span></h2>
<div class="scrollx"><table><thead><tr><th>类型</th><th>地址</th><th>模型</th><th>密钥</th><th>能力</th><th>工具</th></tr></thead><tbody>${provRows}</tbody></table></div>

<form method="post" action="/api/config">
<h2>模型默认（defaults）</h2>
<div class="settings">
${num('defaults.maxTurns', '轮次上限', view.defaults.maxTurns, 'min="1" step="1"')}
${num('defaults.temperature', 'temperature', view.defaults.temperature, 'min="0" step="0.05"')}
${num('defaults.topP', 'topP', view.defaults.topP, 'min="0" step="0.05"')}
${num('defaults.maxTokens', 'maxTokens', view.defaults.maxTokens, 'min="1" step="1"')}
${num('defaults.toolFreshTurns', '折叠保留轮数', view.defaults.toolFreshTurns, 'min="0" step="1"')}
${num('defaults.toolTimeoutMs', '工具截止(ms)', view.defaults.toolTimeoutMs, 'min="0" step="1000"')}
</div>
<h2>爬取与行为（crawl / trace / profile）</h2>
<div class="settings">
${sel('crawl.robots', 'robots', [['respect', 'respect 遵守'], ['ignore', 'ignore 跳过']], view.crawl.robots)}
${sel('crawl.session', '站点浏览态', [['true', '开（游客 cookie/预热）'], ['false', '关（每次冷请求）']], String(view.crawl.session))}
${txt('crawl.cookiesPath', 'cookies 路径', view.crawl.cookiesPath, 'input/cookies.txt')}
${txt('network.proxy', '出站代理（fetch 侧重启生效）', view.network.proxy, 'http://127.0.0.1:7897，留空=直连')}
${sel('trace.autoTitle', 'AI 自动命名', [['true', '开'], ['false', '关']], String(view.trace.autoTitle))}
${sel('profile', '默认角色', profiles.map((p) => [p, p]), view.profile)}
</div>
<h2>响应缓存（cache）</h2>
<div class="settings">
${sel('cache.enabled', '启用', [['true', '开'], ['false', '关']], String(view.cache.enabled))}
${num('cache.ttlHours', '有效期（小时）', view.cache.ttlHours, 'min="0.01" step="0.01"')}
${num('cache.maxEntries', '条目上限', view.cache.maxEntries, 'min="1" step="1"')}
${num('cache.maxMb', '体积上限（MB）', view.cache.maxMb, 'min="0.01" step="0.1"')}
</div>
<h2>路径</h2>
<div class="settings">
${txt('cache.dir', '缓存目录（重启生效）', view.cache.dir, '.cache/web')}
${txt('traceDir', 'trace 目录（重启生效）', view.traceDir, 'traces')}
</div>
<div class="toolbar"><button>保存全部改动</button><span class="mut small" id="flash"></span></div>
</form>${SCRIPT}`);
}

export function cacheEntryPage(key: string, entry: { body: string; label: string; storedAt: number; expiresAt: number }): string {
  return layout('缓存条目', 'cache', `<h1 class="mut" style="font-size:15px">${esc(entry.label)}</h1>
<p class="mut small">key ${esc(key)} · ${formatBytes(Buffer.byteLength(entry.body, 'utf8'))} · 写入 ${fmtTime(new Date(entry.storedAt).toISOString())} · 过期 ${fmtTime(new Date(entry.expiresAt).toISOString())}
· <a href="${esc(safeHref(entry.label.startsWith('search:') ? '#' : entry.label) ?? '#')}">打开原网页</a>
· <a href="/cache">返回</a></p>
<viewer><pre>${esc(entry.body)}</pre></viewer>`);
}

/** 素材页：input/ 目录浏览（与产物同款表格与查看器）。 */
export function inputPage(rows: readonly InputFileRow[]): string {
  const trs = rows.map((r) => `<tr><td><a href="/view?p=${encodeURIComponent(r.path)}">${esc(r.path)}</a></td>
<td class="mut">${formatBytes(r.bytes)}</td><td class="mut small">${fmtTime(r.modifiedAt)}</td>
<td><button class="ico" data-act="del-file" data-p="${esc(r.path)}" title="删除素材文件">🗑</button></td></tr>`).join('');
  return layout('素材', 'inputs', `<p class="mut small">input/ 是用户导入素材区（input-read 只读同源）。cookies 等登录态文件也在此，面板仅本机可访问。</p>
<div class="scrollx"><table><thead><tr><th>文件</th><th>体量</th><th>修改时间</th><th></th></tr></thead><tbody>${trs || '<tr><td colspan="4" class="mut">input/ 为空。</td></tr>'}</tbody></table></div>${SCRIPT}`);
}

/** todo 页。 */
export function todoPage(rows: Awaited<ReturnType<typeof import('./api.js').todoRows>>): string {
  const blocks = rows.map((r) => `<div class="card"><b><a href="/s/${encodeURIComponent(r.sessionId)}">${esc(r.title)}</a></b>
<ul style="margin:6px 0 0;padding-left:20px">${r.todos.map((t) => `<li>${t.status === 'done' ? '☑' : t.status === 'in_progress' ? '▶' : '☐'} ${esc(t.content)}${t.status === 'done' ? ' <span class="mut">(done)</span>' : ''}</li>`).join('')}</ul></div>`).join('');
  return layout('todo', 'todo', `<p class="mut small">来源 traces/todo/（不变式：无任务即无文件）。</p><div class="grid">${blocks || '<p class="mut">当前没有任务清单。</p>'}</div>`);
}

/** 文件查看页：按类型交给浏览器，文本/MD/docx 内联。查看类宽体。 */
export function fileViewPage(path: string, viewer: FileRow['viewer'], body?: { kind: 'md' | 'text'; html?: string; text?: string }): string {
  const head = `<h1 class="mut" style="font-size:15px">${esc(path)}</h1><p class="mut small"><a href="/files">← 产物</a> · <a href="/api/file?p=${encodeURIComponent(path)}" download>下载原件</a></p>`;
  const src = `/api/file?p=${encodeURIComponent(path)}`;
  const media = {
    image: `<viewer><img src="${src}" alt=""></viewer>`,
    audio: `<viewer><audio controls src="${src}"></audio></viewer>`,
    video: `<viewer><video controls src="${src}"></video></viewer>`,
    pdf: `<viewer><iframe src="${src}"></iframe></viewer>`,
    docx: `<viewer><pre>${esc(body?.text ?? '无法解析')}</pre></viewer>`,
    text: body?.kind === 'md' ? `<div class="md">${body.html ?? ''}</div>` : `<viewer><pre>${esc(body?.text ?? '')}</pre></viewer>`,
    other: `<p class="mut">此类型无内嵌查看器。</p>`,
  } as const;
  return layout(path, 'files', head + media[viewer], { wide: true });
}

export function errorPage(code: number, message: string): string {
  return layout(String(code), 'sessions', `<h1 class="mut">${code}</h1><p>${esc(message)} <a href="/">返回</a></p>`);
}

/** 渐进增强脚本。 */
const SCRIPT = `<script>
(function(){
var flash=function(t){var e=document.getElementById('flash');if(e){e.textContent=t;setTimeout(function(){e.textContent='';},2500);}};
// ① 运行表单：提交后按钮进入等待态（同步执行，可能数分钟）
document.querySelectorAll('form.runform').forEach(function(f){f.addEventListener('submit',function(){
  var b=f.querySelector('button');b.disabled=true;b.textContent='运行中…（勿关闭）';
});});
// ② 工具结果两段式懒加载：入视野取头部（2KB），点展开取全文
var slots=document.querySelectorAll('.tool-slot');
if('IntersectionObserver' in window && slots.length){
  var io=new IntersectionObserver(function(es){es.forEach(function(en){
    if(!en.isIntersecting){return;}
    io.unobserve(en.target);
    var el=en.target, pre=el.querySelector('pre'), ph=el.querySelector('.ph');
    fetch(el.dataset.head).then(function(r){return r.json();}).then(function(d){
      if(ph){ph.textContent='';}
      pre.hidden=false;pre.textContent=d.text+(d.truncated?'\\n…（头部 '+d.text.length+'/共 '+d.total+' 字符）':'');
      if(d.truncated){
        var more=pre.parentElement.parentElement.querySelector('.more');
        if(more){more.hidden=false;more.onclick=function(){
          more.textContent='加载中…';
          fetch(el.dataset.full).then(function(r){return r.json();}).then(function(f){pre.textContent=f.text;more.hidden=true;});
        };}
      }
    }).catch(function(){if(ph){ph.textContent='加载失败';}});
  });},{rootMargin:'600px 0px'});
  slots.forEach(function(el){io.observe(el);});
} else {
  slots.forEach(function(el){el.classList.add('nojs');});
}
// ③ pill 头点击展开/收起；首次展开若无内容则拉全文
document.querySelectorAll('.pillhead').forEach(function(h){h.addEventListener('click',function(){
  var pill=h.parentElement;pill.classList.toggle('open');
  var slot=pill.querySelector('.tool-slot');
  if(slot && !slot.dataset.loaded && (slot.classList.contains('nojs') || !pill.querySelector('pre:not([hidden])'))){
    slot.dataset.loaded='1';
    fetch(slot.dataset.full).then(function(r){return r.json();}).then(function(d){
      var ph=slot.querySelector('.ph');if(ph){ph.textContent='';}
      var pre=slot.querySelector('pre');pre.hidden=false;pre.textContent=d.text;});
  }
});});
// ④ 圆点轨道：滚动高亮当前提问
var qa=document.querySelectorAll('.msg.user');var links=document.querySelectorAll('.rail a');
if(qa.length&&'IntersectionObserver' in window){
  var rio=new IntersectionObserver(function(es){es.forEach(function(en){
    if(!en.isIntersecting){return;}
    links.forEach(function(a){a.classList.toggle('on',a.getAttribute('href')==='#'+en.target.id);});
  });},{rootMargin:'-42% 0px -52% 0px'});
  qa.forEach(function(el){rio.observe(el);});
}
// ⑤ 筛选表单：下拉一选即交
document.querySelectorAll('form.filter select').forEach(function(s){s.addEventListener('change',function(){s.form.submit();});});
// ⑥ 操作按钮
document.querySelectorAll('[data-act]').forEach(function(b){b.addEventListener('click',function(){
  var act=b.dataset.act;
  if(act==='copy'){navigator.clipboard.writeText(b.dataset.cmd).then(function(){flash('命令已复制');});return;}
  if(act==='clear-cache'){if(!confirm('清空全部响应缓存？'))return;
    fetch('/api/cache/clear',{method:'POST'}).then(function(r){return r.json();}).then(function(){location.reload();});return;}
  if(act==='del-file'){if(!confirm('删除文件本体？账本行保留（下次列表不再出现）。'))return;
    fetch('/api/files/remove',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path:b.dataset.p})})
    .then(function(r){return r.json();}).then(function(d){if(d.ok){location.reload();}else{flash(d.error);}});return;}
  if(act==='del-cache'){if(!confirm('删除这条缓存？'))return;
    fetch('/api/cache/del',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key:b.dataset.key})})
    .then(function(r){return r.json();}).then(function(){location.reload();});return;}
  var sid=b.dataset.id;
  if(act==='rename'){var t=prompt('新标题（≤40 显示列）',b.dataset.now);
    if(t===null||clean(t)===null){flash('标题无效');return;}
    fetch('/api/s/'+encodeURIComponent(sid)+'/rename',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:t})})
    .then(function(r){return r.json();}).then(function(d){if(d.ok){location.reload();}else{flash(d.error);}});return;}
  if(act==='remove'){if(!confirm('删除此会话的 trace 与 todo 侧车？产物文件不受影响。'))return;
    fetch('/api/s/'+encodeURIComponent(sid)+'/remove',{method:'POST'}).then(function(r){return r.json();}).then(function(d){if(d.ok){location.href='/';}else{flash(d.error);}});}
});});
function clean(s){var t=s.replace(/[\\u0000-\\u001f\\u007f]/g,' ').replace(/\\s+/g,' ').trim();return t===''?null:t;}
})();
</script>`;
