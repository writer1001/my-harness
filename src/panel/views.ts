/**
 * views.ts —— 面板的 HTML 模板（服务端渲染，内联 CSS/JS）
 *
 * 无框架无构建：数据装配全在 api/server，浏览器 JS 只做渐进增强
 * （懒加载、圆点轨道、批量选择、快捷键、状态提示）；关掉 JS 页面仍是完整可用的
 * 表格与表单——筛选/翻页/运行任务全是朴素 GET/POST，303 重定向驱动。
 * 配色即 logger 调色板语义的网页投影（teal=锚点、sky=工具名、orchid=元信息、slate=注脚，
 * amber/rose 只留给警告与失败）；主题定死深色，不做浅色适配、不跟随系统外观。
 *
 * 视觉纪律（"极简但精细化"）：不靠装饰取胜，靠字阶、间距、层级与对齐建立秩序。
 * 四级字阶（h1/正文/小字/注脚）、一套间距刻度、两种卡片层级（.card 信息 / .stat 数字），
 * 窄屏表格转卡片而不是横向滚动——让每个数字在手机上也有名字。
 */
import { cacheHitText, cacheWriteText, formatBytes, formatCount, formatTokens } from '../utils/format.js';
import { contextReviewRows } from '../observability/context-review.js';
import { escapeHtml as esc, safeHref } from './sanitize.js';
import type {
  CacheRow, ConfigView, FileRow, GovernancePreview, InputFileRow, OverviewStats, Paged,
  ProfileView, SessionSummary, Timeline, TimelineItem, ToolPill,
} from './api.js';

/** 布局选项：宽体页用于表格与查看器。 */
interface LayoutOptions {
  readonly wide?: boolean;
}

/** 分页条的输入：当前页、总页数、总条数。 */
interface PagerView {
  readonly page: number;
  readonly pages: number;
  readonly total: number;
}

/** 产物页的筛选条件。 */
interface FilesFilter {
  readonly q: string;
  readonly job: string;
  readonly kind: string;
}

/** 缓存页的筛选条件。 */
interface CacheFilter {
  readonly q: string;
  readonly since: string;
}

/** 缓存配额：条目与字节上限，用于展示占用率。 */
interface CacheQuota {
  readonly maxEntries: number;
  readonly maxBytes: number;
}

/** 缓存详情页的条目视图。 */
interface CacheEntryView {
  readonly body: string;
  readonly label: string;
  readonly storedAt: number;
  readonly expiresAt: number;
}

/** 清理确认页的执行结果（刚执行过时才有）。 */
interface GovernanceExecuted {
  readonly scope: string;
  readonly removed: number;
}

/** 文件查看器的正文载荷：markdown 渲染结果或纯文本。 */
interface FileViewBody {
  readonly kind: 'md' | 'text';
  readonly html?: string;
  readonly text?: string;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {return iso;}
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 状态点：只有圆点与文字，不靠颜色单独表意（色觉障碍下仍可读）。 */
function statusMark(status: string): string {
  const labels: Record<string, string> = { stop: '收敛', max_turns: '轮次上限', error: '失败', cancelled: '已取消' };
  return `<span class="status s-${esc(status)}"></span>${esc((labels[status] ?? status) || '无运行')}`;
}

const NAV = [
  ['dashboard', '工作台', '/dashboard'], ['sessions', '会话', '/'],
  ['files', '产物', '/files'], ['inputs', '素材', '/input'],
  ['cache', '缓存', '/cache'], ['todo', 'todo', '/todo'],
  ['capabilities', '能力', '/capabilities'], ['governance', '治理', '/governance'],
  ['help', '帮助', '/help'], ['settings', '设置', '/settings'],
] as const;

/**
 * 页面 CSP：面板样式与脚本都是单文件内联（无构建哲学），因此 script/style 必须开
 * 'unsafe-inline'；其余一律同源——外部资源进不来，注入成功的脚本也送不出去。
 */
const CSP = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  "img-src 'self' data:", "media-src 'self'", "frame-src 'self'", "connect-src 'self'",
  "form-action 'self'", "base-uri 'none'", "object-src 'none'",
].join('; ');

export function layout(title: string, active: string, body: string, opts: LayoutOptions = {}): string {
  const nav = NAV.map(([key, label, href]) =>
    `<a class="${key === active ? 'on' : ''}" href="${href}">${label}</a>`).join('');
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · dsh</title>
<style>${CSS}</style></head><body>
<header><div class="wrap ${opts.wide === true ? 'wide' : ''}"><span class="brand">dsh</span><nav>${nav}</nav></div></header>
<main class="wrap ${opts.wide === true ? 'wide' : ''}">${body}</main>
<footer class="wrap ${opts.wide === true ? 'wide' : ''}">本地面板 · 与命令行同源同语义 · <a href="/help">快捷键与命令对照</a></footer></body></html>`;
}

const CSS = `
/* 主题定死深色：变量与终端调色板同名同值。冷色常设，暖色只在警告/失败。 */
:root{
  /* 既有调色板逐字保留（与终端 logger 同名同值）；新增 dim/card2 只做层次，不改原值。 */
  --bg:#16181d;--fg:#dde1e7;--mut:#a6b8d4;--dim:#7688a4;--line:#2a2e36;
  --card:#1e2127;--card2:#242832;--pill:#23262d;
  --teal:#45e0d3;--sky:#7cc7ff;--orchid:#c0a8ff;--green:#7ee787;--amber:#fbc860;--rose:#ff8d8d;
  --user:#1d3a5f;--userfg:#bcd7f5;
  --r:12px;--rs:8px;--gap:16px;
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.65 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:840px;margin:0 auto;padding:0 22px}
.wide{max-width:1140px}
header{border-bottom:1px solid var(--line);background:linear-gradient(180deg,#171a1f,#14161a)}
header .wrap{display:flex;align-items:center;gap:10px 22px;min-height:54px;padding:8px 22px;flex-wrap:wrap}
.brand{color:var(--teal);font-weight:700;letter-spacing:.6px;font-size:16px}
nav{display:flex;gap:4px 16px;flex-wrap:wrap;flex:1}
nav a{position:relative;color:var(--mut);text-decoration:none;padding:5px 2px;font-size:13px;transition:color .15s}
nav a:hover{color:var(--fg)}
nav a.on{color:var(--fg);font-weight:600}
nav a.on::after{content:'';position:absolute;left:0;right:0;bottom:0;height:2px;background:var(--teal);border-radius:2px}
main{padding-bottom:56px;min-height:60vh}
footer{border-top:1px solid var(--line);color:var(--dim);font-size:12px;padding:14px 22px 28px;margin-top:40px}

/* 四级字阶：h1 22 / h2 15 / 正文 14 / 注脚 12。标题下方小字用 .lead。 */
h1{font-size:22px;line-height:1.3;font-weight:680;margin:0 0 6px;letter-spacing:-.2px}
h2{font-size:15px;font-weight:620;margin:28px 0 10px;display:flex;align-items:baseline;gap:10px}
h2 .sub{font-size:12px;color:var(--dim);font-weight:400}
.lead{color:var(--mut);font-size:13.5px;margin:0 0 18px}
.mut{color:var(--mut)}.dim{color:var(--dim)}
.small{font-size:12.5px}.micro{font-size:11px}
.tnum{font-variant-numeric:tabular-nums}
.mono{font-family:ui-monospace,Consolas,"SFMono-Regular",monospace}
.cell-main{display:inline-flex;gap:8px;align-items:center;min-width:0}

/* 两种卡片：.card 承载信息，.stat 承载数字。hover 只动边框，不放大。 */
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:14px 16px;transition:border-color .15s}
.card:hover{border-color:#3a414c}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:18px 0 24px}
.stat{position:relative;background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:14px 16px 12px;overflow:hidden;transition:border-color .15s}
.stat:hover{border-color:#3a414c}
.stat::before{content:'';position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--teal);opacity:.75}
.stat.k-sky::before{background:var(--sky)}.stat.k-orchid::before{background:var(--orchid)}.stat.k-green::before{background:var(--green)}
.stat .k{font-size:11px;letter-spacing:.5px;color:var(--mut);text-transform:uppercase}
.stat .v{font-size:25px;line-height:1.25;font-weight:680;font-variant-numeric:tabular-nums;margin-top:5px}
.stat .sub{font-size:11.5px;color:var(--dim);margin-top:3px}

/* 表：数字右对齐便于纵向比较；窄屏转卡片（见 media）。 */
.scrollx{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13.5px}
th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--dim);font-weight:500;font-size:11.5px;text-transform:uppercase;letter-spacing:.4px;white-space:nowrap}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
tbody tr:hover td{background:#1d2026}
a{color:var(--teal);text-decoration:none}
a:hover{text-decoration:underline}

/* 徽标与状态：信息型用冷色，告警才用暖色。 */
.badge{display:inline-block;font-size:11px;border-radius:5px;padding:1px 6px;border:1px solid var(--dim);color:var(--mut);white-space:nowrap}
.badge.k{color:var(--teal);border-color:#2d6a66}
.badge.b{color:var(--sky);border-color:#315b7a}
.badge.p{color:var(--orchid);border-color:#574b78}
.badge.g{color:var(--green);border-color:#39603f}
.badge.w{color:var(--amber);border-color:#6b572c}
.badge.d{color:var(--rose);border-color:#713c3c}
.status{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:6px;vertical-align:middle}
.s-stop{background:var(--green)}.s-max_turns{background:var(--amber)}.s-error{background:var(--rose)}
.s-cancelled,.s-{background:var(--dim)}
.dot-fresh{background:var(--green)}.dot-stale{background:var(--dim)}
.pill-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}

/* 按钮：主按钮实心，次按钮幽灵，危险动作只描边变色。 */
button,.btn{background:var(--pill);color:var(--fg);border:1px solid var(--line);border-radius:var(--rs);padding:6px 12px;font-size:12.5px;cursor:pointer;transition:border-color .15s,transform .15s,background .15s;font-family:inherit}
button:hover{border-color:var(--teal);transform:translateY(-1px)}
button:disabled{opacity:.5;cursor:wait;transform:none}
button.primary,.btn.primary{background:var(--teal);color:#0b1417;border-color:var(--teal);font-weight:620}
button.primary:hover{filter:brightness(1.08)}
button.danger:hover{border-color:var(--rose);color:var(--rose)}
button.ico{background:none;border:none;padding:3px 7px;font-size:13px;color:var(--mut)}
button.ico:hover{color:var(--rose);border:none;transform:none}
.btn{display:inline-block;text-decoration:none}
.btn:hover{text-decoration:none}

/* 表单：统一底色与圆角；label 用小字置顶。 */
form.filter{display:flex;gap:8px;align-items:center;margin:14px 0 18px;flex-wrap:wrap}
form.filter input[type=search]{background:var(--card);border:1px solid var(--line);border-radius:var(--rs);color:var(--fg);padding:7px 12px;width:220px;font-size:13px}
select,input[type=number],input[type=text],textarea{background:var(--card);border:1px solid var(--line);border-radius:var(--rs);color:var(--fg);padding:7px 9px;font-size:13px;font-family:inherit}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--teal)}
form.runform{display:flex;gap:10px;align-items:stretch;margin:16px 0;padding:14px;border:1px solid var(--line);border-radius:var(--r);background:var(--card)}
form.runform textarea{flex:1;background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:var(--rs);padding:9px 12px;resize:vertical;min-height:62px}
form.runform button{align-self:flex-end;white-space:nowrap}
.pager{display:flex;gap:10px;align-items:center;margin:16px 0;font-size:12.5px}
.pager a{text-decoration:none;padding:4px 10px;border:1px solid var(--line);border-radius:var(--rs)}
.pager a:hover{border-color:var(--teal);text-decoration:none}
.pager .now{color:var(--teal);border-color:var(--teal);cursor:default}
.toolbar{display:flex;gap:8px;align-items:center;margin:14px 0 20px;flex-wrap:wrap}
.toolbar h1{margin-right:6px}

/* 会话时间线：圆点轨道占布局位；run-head 从一行灰字改成有层次的摘要条。 */
.tl{display:grid;grid-template-columns:minmax(0,1fr) 18px;gap:14px;align-items:start}
.rail{position:sticky;top:16px;align-self:start;display:flex;flex-direction:column;gap:10px;z-index:5}
.rail a{position:relative;width:9px;height:9px;border-radius:50%;background:var(--line);display:block;flex:none;transition:background .15s}
.rail a:hover,.rail a.on{background:var(--teal);background:var(--teal)}
.rail a:hover::after{content:attr(data-tip);position:absolute;right:16px;top:50%;transform:translateY(-50%);background:var(--card2);border:1px solid var(--line);color:var(--fg);padding:5px 9px;border-radius:var(--rs);white-space:nowrap;max-width:min(320px,45vw);overflow:hidden;text-overflow:ellipsis;font-size:12px}
.runhead{margin:22px 0 12px;padding:10px 14px;background:var(--card);border:1px solid var(--line);border-left:3px solid var(--orchid);border-radius:var(--rs);border-radius:var(--rs);display:flex;gap:6px 14px;align-items:center;flex-wrap:wrap;font-size:12px;color:var(--mut)}
.runhead .rh-when{color:var(--fg);font-weight:600;font-size:13px}
.runhead .sep{color:var(--dim)}
.msg{margin:12px 0;min-width:0}
.msg.user{display:flex;justify-content:flex-end}
.bubble{background:var(--user);color:var(--userfg);border-radius:14px 14px 4px 14px;padding:9px 14px;max-width:78%;white-space:pre-wrap;overflow-wrap:break-word;font-size:13.5px}
.md{overflow-wrap:break-word;min-width:0}
.md h1,.md h2,.md h3{font-size:15px;margin:12px 0 6px}
.md pre{background:var(--card);border:1px solid var(--line);border-radius:var(--rs);padding:10px 12px;overflow-x:auto;font-size:12.5px}
.md code{font-family:ui-monospace,Consolas,monospace}
.md table{margin:8px 0;font-size:12.5px} .md blockquote{border-left:3px solid var(--dim);margin:8px 0;padding:2px 12px;color:var(--mut)}
.md img{max-width:100%}
.pill{background:var(--pill);border:1px solid var(--line);border-radius:10px;margin:8px 0;overflow:hidden}
.pillhead{padding:7px 12px;font-size:12.5px;cursor:pointer;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.pillhead b{font-weight:600;color:var(--sky)}
.plabel{color:var(--fg)} .pbytes{color:var(--dim);font-size:11.5px}
.folded{color:var(--orchid);font-size:10.5px;border:1px solid #574b78;border-radius:4px;padding:0 4px}
.pillbody{display:none;border-top:1px dashed var(--line);padding:8px 12px}
.pill.open .pillbody,.pill .open-note{display:block}
.pillbody pre{margin:0;white-space:pre-wrap;overflow-wrap:break-word;font:12px/1.55 ui-monospace,Consolas,monospace;max-height:460px;overflow-y:auto}
.ph{color:var(--dim);font-size:12px}
hr.compact{border:none;border-top:2px dashed var(--orchid);margin:24px 0}
details.box{background:var(--card);background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:9px 14px;font-size:12.5px;margin:10px 0}
details.box summary{cursor:pointer;color:var(--mut);font-weight:600}
details.box summary:hover{color:var(--fg)}
details.box>div,details.box>table{margin-top:10px}
/* 体检关键指标：默认可见的一行，详细表仍可折叠。 */
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:12px 0 18px}
.metric{background:var(--card);border:1px solid var(--line);border-radius:var(--rs);padding:8px 12px}
.metric .k{font-size:11px;color:var(--mut)}.metric .v{font-size:16px;font-weight:620;margin-top:2px;font-variant-numeric:tabular-nums}

.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:12px}
.settings{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin:12px 0 18px;padding:14px;background:var(--card);border:1px solid var(--line);border-radius:var(--r)}
.settings label{display:flex;flex-direction:column;gap:5px;font-size:11.5px;color:var(--mut)}
.settings input{width:100%}
.settings .ck{flex-direction:row;align-items:center;color:var(--fg);font-size:12.5px}
.settings .wide-field{grid-column:1/-1}
.sticky-save{position:sticky;bottom:0;background:linear-gradient(180deg,transparent,var(--bg) 30%);padding:10px 0;display:flex;gap:10px;align-items:center}

viewer{display:block;min-width:0}
viewer img{max-width:100%;height:auto}
viewer audio,viewer video{width:100%;max-width:100%}
viewer iframe{display:block;width:100%;height:70vh;border:1px solid var(--line);border-radius:10px;background:#000}
viewer pre{white-space:pre-wrap;overflow-wrap:break-word;font:12.5px/1.6 ui-monospace,Consolas,monospace}
.empty{padding:28px 16px;text-align:center;color:var(--dim);border:1px dashed var(--line);border-radius:var(--r);margin:16px 0}
.hint{background:var(--card);border:1px solid var(--line);border-left:3px solid var(--sky);border-radius:var(--rs);padding:10px 14px;font-size:12.5px;color:var(--mut);margin:14px 0}
kbd{background:var(--card2);border:1px solid var(--line);border-bottom-width:2px;border-radius:4px;padding:1px 6px;font:11px ui-monospace,monospace;color:var(--fg)}
.meter{height:4px;background:var(--card2);border-radius:2px;overflow:hidden;margin-top:6px}
.meter>i{display:block;height:100%;background:var(--teal)}
.meter.warn>i{background:var(--amber)}
.meter.risk>i{background:var(--rose)}

/* 窄窗：表格转卡片，td 前补 data-label；不再横向滚动猜列。 */
@media(max-width:680px){
  .wrap{padding:0 14px}header .wrap{padding:8px 14px}body{font-size:13.5px}h1{font-size:19px}
  .runform{flex-direction:column}.runform button{align-self:stretch}
  .stats{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.stat .v{font-size:21px}
  table,thead,tbody,tr,td{display:block;width:100%}
  thead{display:none}
  tbody tr{border:1px solid var(--line);border-radius:var(--rs);padding:6px 12px;margin-bottom:8px;background:var(--card)}
  tbody tr:hover td{background:none}
  td{border:none;padding:5px 0;display:flex;gap:10px;justify-content:space-between;align-items:baseline}
  td::before{content:attr(data-label);color:var(--dim);font-size:11px;flex:none;text-transform:uppercase;letter-spacing:.3px}
  td.num{text-align:right}
  td .cell-main{margin-left:auto}
  .tl{grid-template-columns:minmax(0,1fr) 14px;gap:8px}.bubble{max-width:92%}
  .metrics{grid-template-columns:repeat(2,minmax(0,1fr))}
}
`;

/** 通用 GET 筛选表单；窄屏下按钮独占一行由 CSS 的 flex-wrap 处理。 */
function filterForm(q: string, selects: Array<[name: string, label: string, options: Array<[value: string, text: string]>, current: string]>, placeholder = '标题关键词…'): string {
  const fields = selects.map(([name, label, options, current]) => {
    const opts = [`<option value="">${label}：全部</option>`,
      ...options.map(([v, text]) => `<option value="${esc(v)}" ${v === current ? 'selected' : ''}>${esc(text)}</option>`)].join('');
    return `<select name="${name}" aria-label="${esc(label)}">${opts}</select>`;
  }).join('');
  return `<form method="get" class="filter">${fields}
<input type="search" name="q" placeholder="${esc(placeholder)}" value="${esc(q)}"><button>筛选</button></form>`;
}

function pager(view: PagerView, link: (p: number) => string): string {
  if (view.pages <= 1) {return `<p class="mut small">共 ${view.total} 条。</p>`;}
  const btn = (p: number, text: string, disabled = false): string =>
    disabled ? `<span class="mut">‹${text}›</span>` : `<a href="${link(p)}">${text}</a>`;
  return `<div class="pager">${btn(view.page - 1, '上一页', view.page <= 1)}
<span class="mut small">第 ${view.page} / ${view.pages} 页 · 共 ${view.total} 条</span>
${btn(view.page + 1, '下一页', view.page >= view.pages)}</div>`;
}

function statCard(kind: string, label: string, value: string, sub: string): string {
  return `<div class="stat ${kind === '' ? '' : `k-${kind}`}"><div class="k">${esc(label)}</div><div class="v">${esc(value)}</div><div class="sub">${esc(sub)}</div></div>`;
}

/** 空态统一形状：告诉用户"为什么空"和"下一步做什么"。 */
function empty(text: string): string {return `<div class="empty">${esc(text)}</div>`;}

// —— 首页仪表盘 ——

export function dashboardPage(s: OverviewStats): string {
  const hit = cacheHitText(s.usage);
  const written = cacheWriteText(s.usage);
  const cards = `<div class="stats">
${statCard('', '会话', formatCount(s.sessions), `${s.runs} 次运行`)}
${statCard('sky', '轮次', formatCount(s.turns), `工具调用 ${formatCount(s.toolCalls)} 次`)}
${statCard('orchid', '提示 token', s.usage !== undefined ? formatTokens(s.usage.promptTokens) : '—', hit ?? '无缓存遥测')}
${statCard('green', '产物', formatCount(s.artifacts), formatBytes(s.artifactBytes) + ' 在盘')}
</div>`;
  const recent = s.recent.length === 0 ? empty('还没有会话，用下面的表单跑第一轮。')
    : `<div class="scrollx"><table><thead><tr><th>会话</th><th>角色</th><th>状态</th><th class="num">token</th><th>最后活跃</th></tr></thead><tbody>
${s.recent.map((r) => `<tr><td data-label="会话"><a href="/s/${encodeURIComponent(r.sessionId)}">${esc(r.title)}</a>${r.parentSession !== undefined ? ' <span class="badge p">子任务</span>' : ''}</td>
<td data-label="角色">${esc(r.profile)}</td><td data-label="状态">${statusMark(r.status)}</td>
<td class="num" data-label="token">${r.usage !== undefined ? formatTokens(r.usage.totalTokens) : '—'}</td>
<td class="mut small" data-label="最后活跃">${fmtTime(r.modifiedAt)}</td></tr>`).join('')}
</tbody></table></div>`;
  const actions = `<div class="grid">
<div class="card"><b>跑一轮任务</b><div class="mut small">网页版 <span class="mono">dsh prompt</span>；结果落盘后可在此续跑。</div></div>
<div class="card"><b><a href="/capabilities">角色与工具</a></b><div class="mut small">预设角色、工具域与契约一览。</div></div>
<div class="card"><b><a href="/governance">治理与核对</a></b><div class="mut small">超期会话、孤儿清单、产物账实——等价 <span class="mono">dsh prune</span>。</div></div>
<div class="card"><b><a href="/help">命令对照</a></b><div class="mut small">面板操作与命令行的对应关系，以及快捷键。</div></div>
</div>`;
  const runForm = `<form method="post" action="/api/run" class="runform">
<input type="hidden" name="runKey" value="__NEW__">
<select name="profile" title="角色预设" id="dash-profile">${PROFILE_PLACEHOLDER}</select>
<textarea name="text" rows="2" placeholder="任务内容——提交后同步执行，完成自动跳入会话。" required></textarea>
<button class="primary">运行</button></form>`;
  const note = written === undefined ? '' : `<div class="hint">缓存写入溢价：${esc(written)}。写入只在首次出现，命中后按折扣计费。</div>`;
  return layout('工作台', 'dashboard', `<h1>工作台</h1>
<p class="lead">对话历史、产物、缓存与治理的本地入口——与命令行共用同一份事实。</p>
${cards}${note}
<h2>新任务</h2>${runForm}
<h2>最近会话 <span class="sub">按最后活跃排序</span></h2>${recent}
<h2>快捷入口</h2>${actions}${SCRIPT}`);
}

/** 仪表盘的角色下拉在服务端渲染时由 sessions 路由填入；这里留占位由调用方替换。 */
const PROFILE_PLACEHOLDER = '__PROFILES__';
export function withProfiles(html: string, profiles: readonly string[], current: string): string {
  const opts = profiles.map((p) => `<option ${p === current ? 'selected' : ''}>${esc(p)}</option>`).join('');
  return html.replace(PROFILE_PLACEHOLDER, opts);
}

// —— 会话列表 ——

export type SessionFilter = { q: string; status: string; profile: string; sort?: string };

export function sessionsPage(
  view: Paged<SessionSummary>, f: SessionFilter,
  profiles: readonly string[], defaultProfile: string, link: (p: number) => string,
): string {
  const statusOptions: Array<[string, string]> = [
    ['stop', '✓ 收敛'], ['max_turns', '⚠ 轮次上限'], ['error', '✗ 失败'], ['cancelled', '⊘ 已取消'],
  ];
  const sortOptions: Array<[string, string]> = [['recent', '最近活跃'], ['tokens', 'token 最多'], ['turns', '轮次最多'], ['calls', '工具最多']];
  const facets = view.facets ?? {};
  const rows = view.rows.map((s) => {
    const u = s.usage;
    const hit = cacheHitText(u);
    const sub = s.parentSession !== undefined
      ? ` <span class="badge p"><a href="/s/${encodeURIComponent(s.parentSession)}">↳ 子任务</a></span>` : '';
    return `<tr><td data-label="会话"><span class="cell-main"><input type="checkbox" class="pick" value="${esc(s.sessionId)}" aria-label="选择会话"><a href="/s/${encodeURIComponent(s.sessionId)}">${esc(s.title)}</a>${sub}</span></td>
<td data-label="角色">${esc(s.profile)}</td>
<td data-label="状态">${statusMark(s.status)}</td>
<td class="num" data-label="轮次">${s.turns}</td>
<td class="num" data-label="工具">${s.toolCalls}</td>
<td class="num" data-label="token">${u !== undefined ? `↑${formatTokens(u.promptTokens)} ↓${formatTokens(u.completionTokens)}` : '—'}${hit !== undefined ? `<span class="sub">${esc(hit)}</span>` : ''}</td>
<td class="mut small" data-label="最后活跃">${fmtTime(s.modifiedAt)}</td></tr>`;
  }).join('');
  const table = view.rows.length === 0 ? empty('没有匹配的会话。调整筛选条件，或跑一轮新任务。')
    : `<div class="scrollx"><table><thead><tr><th>会话</th><th>角色</th><th>状态</th><th class="num">轮次</th><th class="num">工具</th><th class="num">token</th><th>最后活跃</th></tr></thead><tbody>${rows}</tbody></table></div>
<div class="toolbar"><button id="batch-remove" class="danger small">删除所选会话</button><span class="mut small" id="flash"></span></div>`;
  const runForm = `<h2>新任务</h2><form method="post" action="/api/run" class="runform">
<input type="hidden" name="runKey" value="__NEW__">
<select name="profile" title="角色预设">${profiles.map((p) => `<option ${p === defaultProfile ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select>
<textarea name="text" rows="2" placeholder="任务内容——提交后同步执行（视工具数可能耗时数分钟），完成自动跳入会话。" required></textarea>
<button class="primary">运行</button></form>`;
  return layout('会话', 'sessions', `${runForm}
${filterForm(f.q, [
  ['status', '状态', statusOptions, f.status],
  ['profile', '角色', (facets.profiles ?? []).map((p) => [p, p]), f.profile],
  ['sort', '排序', sortOptions, f.sort ?? 'recent'],
])}
${table}${pager(view, link)}${SCRIPT}`);
}

// —— 时间线 ——

export function timelinePage(t: Timeline): string {
  const railItems: string[] = [];
  const bodies = t.items.map((item) => renderItem(t.sessionId, item, railItems));
  const rail = `<div class="rail">${railItems.join('')}</div>`;
  const toolbar = `<div class="toolbar">
<h1 id="title">${esc(t.title)}</h1>
<button data-act="rename" data-id="${esc(t.sessionId)}" data-now="${esc(t.title)}">改名</button>
<button data-act="remove" data-id="${esc(t.sessionId)}" class="danger">删除</button>
<a class="btn small" href="/api/s/${encodeURIComponent(t.sessionId)}/export" download>导出 Markdown</a>
<button data-act="copy" data-cmd="dsh continue ${esc(t.sessionId)}">复制 continue 命令</button>
<span class="mut small" id="flash"></span></div>`;
  const runForm = `<form method="post" action="/api/run" class="runform">
<input type="hidden" name="sessionId" value="${esc(t.sessionId)}">
<input type="hidden" name="runKey" value="${esc(t.sessionId)}">
<textarea name="text" rows="2" placeholder="下一轮任务——本页续跑（等价 dsh continue 后提问）。" required></textarea>
<button class="primary">运行</button></form>`;
  return layout(t.title, 'sessions', `<div class="tl"><div>${toolbar}${contextInsight(t)}${bodies.join('')}${runForm}</div>${rail}</div>${SCRIPT}`);
}

/** 体检：关键指标默认可见（成本是用户最关心的），详细表仍折叠在下面。 */
function contextInsight(t: Timeline): string {
  const r = t.review;
  const hit = cacheHitText(r.usage);
  const written = cacheWriteText(r.usage);
  const metric = (k: string, v: string): string => `<div class="metric"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`;
  const cards = `<div class="metrics">
${metric('提示 token', r.usage !== undefined ? formatTokens(r.usage.promptTokens) : '—')}
${metric('缓存', hit !== undefined ? hit.replace('缓存命中 ', '') : '—')}
${metric('写入溢价', written !== undefined ? written.replace('缓存写入 ', '') : '—')}
${metric('工具结果占比', `${Math.round(r.toolShare * 100)}%`)}
${metric('重复占比', `${Math.round(r.duplicateShare * 100)}%`)}
</div>`;
  const rows = contextReviewRows(r).map(([label, value]) =>
    `<tr><th>${esc(label)}</th><td class="mut small">${esc(value)}</td></tr>`).join('');
  return cards + `<details class="box"><summary>上下文体检 · 全部指标（离线快照，读日志不改窗口）</summary>
<div class="scrollx"><table><tbody>${rows}</tbody></table></div></details>`;
}

function renderItem(sid: string, item: TimelineItem, rail: string[]): string {
  switch (item.kind) {
    case 'run-head': {
      const u = item.usage;
      const hit = cacheHitText(u);
      const written = cacheWriteText(u);
      return `<div class="runhead"><span class="rh-when">${fmtTime(item.startedAt)}</span>
<span>${item.turns} 轮</span><span class="sep">·</span><span>工具 ${item.toolCalls} 次</span>
${u !== undefined ? `<span class="sep">·</span><span>↑${formatTokens(u.promptTokens)} ↓${formatTokens(u.completionTokens)}</span>` : ''}
${hit !== undefined ? `<span>${esc(hit)}</span>` : ''}${written !== undefined ? `<span>${esc(written)}</span>` : ''}
<span>${statusMark(item.finishReason)}</span></div>`;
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
      return `<hr class="compact"><details class="box"><summary>上下文压缩 · 锚点 ${esc(item.startMessageId.slice(0, 8))}…</summary><div>${esc(item.summary)}</div></details>`;
    case 'fold-note':
      return `<div class="pill"><div class="pillhead"><b>${esc(item.label)}</b><span class="pbytes">${formatCount(item.chars)}</span></div>
<div class="pillbody open-note"><pre class="ph">孤儿结果，片段：${esc(item.text)}…</pre></div></div>`;
    default: {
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
    + `<span class="pbytes" data-chars="${p.chars}">${p.chars > 0 ? formatCount(p.chars) : ''}</span>`
    + (p.folded ? '<span class="folded">窗口中已折叠</span>' : '') + '</div>'
    + `<div class="pillbody"><div class="tool-slot" data-head="${base}?head=2048" data-full="${base}">`
    + '<span class="ph">结果将在滚动到此加载…</span><pre hidden></pre></div>'
    + '<button class="more" hidden>展开全文</button></div></div>';
}

// —— 产物 / 缓存 / 素材 / todo ——

export function filesPage(
  view: Paged<FileRow>, f: FilesFilter, link: (p: number) => string,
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
    .map(([kind, list]) => `<h2><span class="badge k">${esc(kind)}</span> <span class="sub">${list.length} 项 · ${formatBytes(list.reduce((n, r) => n + r.bytes, 0))}</span></h2>
<div class="scrollx"><table><thead><tr><th>产物</th><th class="num">体量</th><th>来源会话</th><th>时间</th><th></th></tr></thead><tbody>
${list.map((r) => `<tr><td data-label="产物"><a href="/view?p=${encodeURIComponent(r.path)}">${esc(r.path)}</a>${sourceLink(r.url)}</td>
<td class="num mut" data-label="体量">${formatBytes(r.bytes)}</td>
<td class="small" data-label="来源会话">${r.session !== undefined
  ? `<a href="/s/${encodeURIComponent(r.session)}">${esc(r.sessionTitle ?? r.session.slice(0, 8))}</a>`
  : '<span class="dim">—</span>'}</td>
<td class="mut small" data-label="时间">${fmtTime(r.at)}</td>
<td data-label="操作"><button class="ico" data-act="del-file" data-p="${esc(r.path)}" title="删除文件本体">🗑</button></td></tr>`).join('')}
</tbody></table></div>`).join('');
  const sections = [...groups.entries()].map(([job, kinds]) => job === ''
    ? kindBlocks(kinds)
    : `<h2 style="border-bottom:1px solid var(--line);padding-bottom:4px">${esc(job)}</h2>${kindBlocks(kinds)}`).join('');
  const totalBytes = view.rows.reduce((n, r) => n + r.bytes, 0);
  const card = statCard('green', '当前页产物', formatCount(view.rows.length), formatBytes(totalBytes) + ' · 只列在盘文件');
  return layout('产物', 'files', `<h1>产物</h1><p class="lead">账本 <span class="mono">output/manifest.jsonl</span>；按目录布局分组，只列还在盘上的文件。</p>
<div class="stats">${card}</div>${bar}
${sections || empty('没有匹配的产物。')}${pager(view, link)}${SCRIPT}`);
}

function sourceLink(url: string): string {
  const href = safeHref(url);
  return href !== undefined ? `<span class="sub"><a href="${esc(href)}" rel="noopener">源URL</a></span>` : '';
}

export function cachePage(
  view: Paged<CacheRow>, dir: string, f: CacheFilter, link: (p: number) => string,
  quota?: CacheQuota,
): string {
  const trs = view.rows.map((r) => `<tr><td data-label="标签"><a href="/cache/k/${encodeURIComponent(r.key)}">${esc(r.label)}</a></td>
<td class="num mut" data-label="体量">${formatBytes(r.bytes)}</td>
<td data-label="新鲜度"><span class="status ${r.fresh ? 'dot-fresh' : 'dot-stale'}"></span>${r.fresh ? '新鲜' : '过期'}</td>
<td class="mut small" data-label="写入">${fmtTime(new Date(r.storedAt).toISOString())}</td>
<td class="mut small" data-label="过期">${fmtTime(new Date(r.expiresAt).toISOString())}</td>
<td data-label="操作"><button class="ico" data-act="del-cache" data-key="${esc(r.key)}" title="删除此条缓存">✕</button></td></tr>`).join('');
  const bytes = view.rows.reduce((n, r) => n + r.bytes, 0);
  const fresh = view.rows.filter((r) => r.fresh).length;
  const entryPct = quota !== undefined && quota.maxEntries > 0 ? Math.min(100, Math.round(view.total / quota.maxEntries * 100)) : undefined;
  const cards = `<div class="stats">
${statCard('', '条目', formatCount(view.total), entryPct !== undefined ? `配额占用 ${entryPct}%` : '本页 ' + view.rows.length + ' 条')}
${statCard('sky', '本页体量', formatBytes(bytes), `新鲜 ${fresh} / 过期 ${view.rows.length - fresh}`)}
${statCard('green', '新鲜度', view.rows.length === 0 ? '—' : Math.round(fresh / view.rows.length * 100) + '%', '下次请求会再验证过期项')}
</div>`;
  return layout('缓存', 'cache', `<h1>缓存</h1>
<p class="lead">目录 <span class="mono">${esc(dir)}</span> · 参数在 <a href="/settings">设置</a> <span class="mut small" id="flash"></span></p>
${cards}
<div class="toolbar"><button data-act="clear-cache" class="danger small">清空全部</button></div>
${filterForm(f.q, [['since', '写入时间', [['1h', '1 小时内'], ['6h', '6 小时内'], ['24h', '24 小时内'], ['7d', '7 天内']], f.since]], 'URL/查询词…')}
<div class="scrollx"><table><thead><tr><th>标签（URL/查询）</th><th class="num">体量</th><th>新鲜度</th><th>写入</th><th>过期</th><th></th></tr></thead><tbody>${trs || '<tr><td colspan="6" class="mut">无匹配条目</td></tr>'}</tbody></table></div>${pager(view, link)}${SCRIPT}`);
}

export function cacheEntryPage(key: string, entry: CacheEntryView): string {
  return layout('缓存条目', 'cache', `<h1 class="mut" style="font-size:15px">${esc(entry.label)}</h1>
<p class="mut small">key <span class="mono">${esc(key)}</span> · ${formatBytes(Buffer.byteLength(entry.body, 'utf8'))} · 写入 ${fmtTime(new Date(entry.storedAt).toISOString())} · 过期 ${fmtTime(new Date(entry.expiresAt).toISOString())}
· <a href="${esc(safeHref(entry.label.startsWith('search:') ? '#' : entry.label) ?? '#')}">打开原网页</a>
· <a href="/cache">返回</a></p>
<viewer><pre>${esc(entry.body)}</pre></viewer>`);
}

export function inputPage(rows: readonly InputFileRow[]): string {
  const trs = rows.map((r) => `<tr><td data-label="文件"><a href="/view?p=${encodeURIComponent(r.path)}">${esc(r.path)}</a></td>
<td class="num mut" data-label="体量">${formatBytes(r.bytes)}</td><td class="mut small" data-label="修改时间">${fmtTime(r.modifiedAt)}</td>
<td data-label="操作"><button class="ico" data-act="del-file" data-p="${esc(r.path)}" title="删除素材文件">🗑</button></td></tr>`).join('');
  return layout('素材', 'inputs', `<h1>素材</h1><p class="lead"><span class="mono">input/</span> 是用户导入素材区（input-read 只读同源）。cookies 等登录态文件也在此，面板仅本机可访问。</p>
<div class="scrollx"><table><thead><tr><th>文件</th><th class="num">体量</th><th>修改时间</th><th></th></tr></thead><tbody>${trs || '<tr><td colspan="4" class="mut">input/ 为空。</td></tr>'}</tbody></table></div>${SCRIPT}`);
}

export function todoPage(rows: Awaited<ReturnType<typeof import('./api.js').todoRows>>): string {
  const blocks = rows.map((r) => `<div class="card"><b><a href="/s/${encodeURIComponent(r.sessionId)}">${esc(r.title)}</a></b>
<ul style="margin:6px 0 0;padding-left:20px">${r.todos.map((t) => `<li>${t.status === 'done' ? '☑' : t.status === 'in_progress' ? '▶' : '☐'} ${esc(t.content)}${t.status === 'done' ? ' <span class="mut">(done)</span>' : ''}</li>`).join('')}</ul></div>`).join('');
  return layout('todo', 'todo', `<h1>任务清单</h1><p class="lead">来源 <span class="mono">traces/todo/</span>（不变式：无任务即无文件）。</p>
<div class="grid">${blocks || empty('当前没有任务清单。')}</div>`);
}

// —— 设置 ——

export function settingsPage(view: ConfigView, profiles: readonly string[], saved: boolean): string {
  const num = (name: string, label: string, value: number, attrs: string): string =>
    `<label>${esc(label)}<input type="number" name="${name}" value="${value}" ${attrs}></label>`;
  const sel = (name: string, label: string, options: Array<[string, string]>, current: string): string =>
    `<label>${esc(label)}<select name="${name}">${options.map(([v, text]) =>
      `<option value="${esc(v)}" ${v === current ? 'selected' : ''}>${esc(text)}</option>`).join('')}</select></label>`;
  const txt = (name: string, label: string, value: string, placeholder: string): string =>
    `<label>${esc(label)}<input type="text" name="${name}" value="${esc(value)}" placeholder="${esc(placeholder)}"></label>`;
  const provRows = view.providers.map((p) => `<tr><td data-label="类型">${esc(p.type)}</td><td class="mut small" data-label="地址">${esc(p.baseUrl)}</td>
<td data-label="模型">${esc(p.model)}</td><td class="mut small" data-label="密钥">${esc(p.keyMask)}</td>
<td data-label="能力">${p.vision ? '<span class="badge k">vision</span>' : '<span class="dim small">文本</span>'}</td>
<td data-label="工具">${p.tools ? '<span class="badge k">原生工具</span>' : '<span class="dim small">文本协议</span>'}</td>
<td data-label="缓存断点">${p.cacheControl ? '<span class="badge p">ephemeral</span>' : '<span class="dim small">关</span>'}</td></tr>`).join('');
  const save = `<div class="sticky-save"><button class="primary">保存全部改动</button>
<span class="mut small" id="flash">${saved ? '已保存 · ' : ''}局部回写：注释、键序与未触字段（含密钥）逐字节不动</span></div>`;
  return layout('设置', 'settings', `<h1>配置 <span class="lead" style="display:inline">config.json</span></h1>
<p class="lead">能就地生效的立即生效；目录位置改动需重启面板。</p>
<h2>模型后端 <span class="sub">只读；增删改与密钥请编辑 config.json</span></h2>
<div class="scrollx"><table><thead><tr><th>类型</th><th>地址</th><th>模型</th><th>密钥</th><th>能力</th><th>工具</th><th>缓存断点</th></tr></thead><tbody>${provRows}</tbody></table></div>
<form method="post" action="/api/config">
<h2>模型默认 <span class="sub">defaults</span></h2>
<div class="settings">
${num('defaults.maxTurns', '轮次上限', view.defaults.maxTurns, 'min="1" step="1"')}
${num('defaults.temperature', 'temperature', view.defaults.temperature, 'min="0" step="0.05"')}
${num('defaults.topP', 'topP', view.defaults.topP, 'min="0" step="0.05"')}
${num('defaults.maxTokens', 'maxTokens', view.defaults.maxTokens, 'min="1" step="1"')}
${num('defaults.toolFreshTurns', '折叠保留轮数', view.defaults.toolFreshTurns, 'min="0" step="1"')}
${num('defaults.toolTimeoutMs', '工具截止(ms)', view.defaults.toolTimeoutMs, 'min="0" step="1000"')}
${num('defaults.maxParallelTools', '并发上限', view.defaults.maxParallelTools, 'min="1" step="1"')}
</div>
<h2>爬取与行为 <span class="sub">crawl / trace / profile</span></h2>
<div class="settings">
${sel('crawl.robots', 'robots', [['respect', 'respect 遵守'], ['ignore', 'ignore 跳过']], view.crawl.robots)}
${sel('crawl.session', '站点浏览态', [['true', '开（游客 cookie/预热）'], ['false', '关（每次冷请求）']], String(view.crawl.session))}
${txt('crawl.cookiesPath', 'cookies 路径', view.crawl.cookiesPath, 'input/cookies.txt')}
${txt('network.proxy', '出站代理（fetch 侧重启生效）', view.network.proxy, 'http://127.0.0.1:7897，留空=直连')}
${sel('trace.autoTitle', 'AI 自动命名', [['true', '开'], ['false', '关']], String(view.trace.autoTitle))}
${sel('profile', '默认角色', profiles.map((p) => [p, p]), view.profile)}
</div>
<h2>响应缓存 <span class="sub">cache</span></h2>
<div class="settings">
${sel('cache.enabled', '启用', [['true', '开'], ['false', '关']], String(view.cache.enabled))}
${num('cache.ttlHours', '有效期（小时）', view.cache.ttlHours, 'min="0.01" step="0.01"')}
${num('cache.maxEntries', '条目上限', view.cache.maxEntries, 'min="1" step="1"')}
${num('cache.maxMb', '体积上限（MB）', view.cache.maxMb, 'min="0.01" step="0.1"')}
</div>
<h2>路径 <span class="sub">改动需重启</span></h2>
<div class="settings">
${txt('cache.dir', '缓存目录', view.cache.dir, '.cache/web')}
${txt('traceDir', 'trace 目录', view.traceDir, 'traces')}
</div>
${save}</form>${SCRIPT}`);
}

// —— 能力、帮助、治理 ——

/** 工具域是静态说明，角色来自 profiles；两者一页展示，避免"面板看不到项目会什么"。 */
export function capabilitiesPage(profiles: readonly ProfileView[]): string {
  const DOMAINS: Array<[string, string, string]> = [
    ['web', '抓取 / 搜索 / 渲染 / 爬取', 'web-fetch · web-search · web-render · crawl'],
    ['download', '文件与媒体下载', 'file-download · media-download · bulk-download'],
    ['fs', '本地文件读写与检索', 'file-read · file-write · search-content · document-read'],
    ['agent', 'shell / 子代理 / 任务清单', 'shell · task · todo-write'],
    ['memory', '长期记忆索引', 'memory-read · memory-write'],
    ['sites', '站点适配器', 'bilibili'],
  ];
  const cards = profiles.map((p) => `<div class="card"><b>${esc(p.name)}</b>
<div class="mut small" style="margin:5px 0 8px">${esc(p.summary || '（无系统提示词摘要）')}</div>
<div class="pill-row">${p.tools.map((t) => `<span class="badge b">${esc(t)}</span>`).join('')}</div>
${p.maxChars !== undefined ? `<div class="sub">压缩阈值 ${formatCount(p.maxChars)} 字符</div>` : ''}</div>`).join('');
  const rows = DOMAINS.map(([name, desc, tools]) => `<tr><td data-label="域"><span class="badge k">${esc(name)}</span></td>
<td data-label="能力">${esc(desc)}</td><td class="mono mut small" data-label="工具">${esc(tools)}</td></tr>`).join('');
  return layout('能力', 'capabilities', `<h1>角色与工具</h1>
<p class="lead">行为由角色文件切换；模型只按接口方言分支，工具按域组织。这里是面板能看到的全部能力。</p>
<h2>预设角色 <span class="sub">${profiles.length} 个</span></h2>
<div class="grid">${cards || empty('profiles 目录为空。')}</div>
<h2>工具域</h2>
<div class="scrollx"><table><thead><tr><th>域</th><th>能力</th><th>代表工具</th></tr></thead><tbody>${rows}</tbody></table></div>
<h2>关键契约</h2>
<div class="grid">
<div class="card"><b>单一输出闸门</b><div class="mut small">stdout 只放答案，诊断全走 stderr——<span class="mono">&gt; report.md</span> 得到干净正文。</div></div>
<div class="card"><b>历史只追加</b><div class="mut small">完整过程 append-only 落盘，与发给模型的内存窗口分家，可查看、重放、续跑。</div></div>
<div class="card"><b>确定性投影</b><div class="mut small">发送前折叠过期工具结果；文案无时钟无随机，守住服务商前缀缓存。</div></div>
<div class="card"><b>子代理隔离</b><div class="mut small">递归复用同一装配，深度锁死一层，额度并入父轮。</div></div>
</div>${SCRIPT}`);
}

export function helpPage(): string {
  const rows: Array<[string, string, string]> = [
    ['dsh prompt "任务"', '跑一轮并输出答案', '首页 / 会话页任务表单'],
    ['dsh continue <id>', '从 trace 恢复会话继续', '时间线底部续跑表单；「复制 continue 命令」'],
    ['dsh trace', '列出会话', '会话列表（支持筛选排序）'],
    ['dsh trace <目标>', '查看某次 trace', '会话时间线'],
    ['dsh trace review <目标>', '上下文体检', '时间线顶部指标条 + 全部指标表'],
    ['dsh trace rename / remove', '改名 / 删除', '时间线按钮、列表批量删除'],
    ['dsh cache stat / clear', '缓存统计 / 清空', '缓存页概览卡与清空按钮'],
    ['dsh prune [--apply] [--orphans]', '历史与产物治理', '治理页预览与执行'],
    ['dsh doctor', '适配器自检（只读，不烧额度）', '—（命令行专属）'],
    ['dsh preview', '渲染管线目检', '命令行专属（零网络零模型）'],
    ['dsh panel', '打开本面板', '—'],
  ];
  const trs = rows.map(([cmd, desc, ui]) => `<tr><td class="mono small" data-label="命令">${esc(cmd)}</td>
<td data-label="作用">${esc(desc)}</td><td class="mut small" data-label="面板对应">${esc(ui)}</td></tr>`).join('');
  return layout('帮助', 'help', `<h1>帮助</h1><p class="lead">面板与命令行共用同一批函数、同一份数据语义；这里给出操作对应关系。</p>
<h2>命令对照</h2>
<div class="scrollx"><table><thead><tr><th>命令</th><th>作用</th><th>面板对应</th></tr></thead><tbody>${trs}</tbody></table></div>
<h2>快捷键</h2>
<div class="grid">
<div class="card"><b><kbd>/</kbd> 聚焦搜索</b><div class="mut small">在列表页把光标移到搜索框。</div></div>
<div class="card"><b><kbd>?</kbd> 打开帮助</b><div class="mut small">任意页面跳到本页。</div></div>
<div class="card"><b><kbd>Esc</kbd> 取消聚焦</b><div class="mut small">退出搜索框，避免误触。</div></div>
</div>
<div class="hint">写操作与命令行落在同一个字节结果上；关掉浏览器脚本，筛选、翻页、运行与配置保存仍可用。</div>${SCRIPT}`);
}

export function governancePage(
  preview: GovernancePreview, keepDays: number, executed?: GovernanceExecuted,
): string {
  const q = (n: number): string => String(n);
  const expired = preview.expired.map((e) => `<tr><td data-label="会话"><a href="/s/${encodeURIComponent(e.id)}">${esc(e.title)}</a></td>
<td class="num" data-label="闲置">${e.viaParent !== undefined ? (e.orphan === true ? '父不在册' : '随父连带') : `${e.ageDays} 天`}</td><td class="num mut" data-label="体量">${formatBytes(e.bytes)}</td></tr>`).join('');
  const sidecars = preview.straySidecars.map((e) => `<tr><td class="mono small" data-label="路径">${esc(e.path)}</td>
<td class="num" data-label="闲置">${e.ageDays} 天</td><td class="num mut" data-label="体量">${formatBytes(e.bytes)}</td></tr>`).join('');
  const unlisted = preview.unlisted.map((e) => `<tr><td class="mono small" data-label="路径">${esc(e.path)}</td>
<td class="num mut" data-label="体量">${formatBytes(e.bytes)}</td></tr>`).join('');
  const flash = executed !== undefined
    ? `<div class="hint">已执行 ${esc(executed.scope)}：删除 ${executed.removed} 个文件。</div>` : '';
  return layout('治理', 'governance', `<h1>治理与核对</h1>
<p class="lead">默认只预览。<span class="mono">dsh prune</span> 的同语义网页形态：删除范围只到会话记录与 todo 侧车；产物侧只列未入账文件，幽灵行只报告不销账。</p>
${flash}
<form method="get" class="filter"><label class="small mut">保留最近 <input type="number" name="keep" value="${q(keepDays)}" min="0" step="1" style="width:80px"> 天（0=全清）</label><button>预览</button></form>
<div class="stats">
${statCard('', '超期会话', q(preview.expired.length), formatBytes(preview.expired.reduce((n, e) => n + e.bytes, 0)))}
${statCard('sky', '无主清单', q(preview.straySidecars.length), '残留的 todo 侧车')}
${statCard('orchid', '未入账产物', q(preview.unlisted.length), '盘上有、账上无名')}
${statCard('green', '幽灵行', q(preview.ghosts), '账上有、盘上无 · 只报告')}
</div>
<h2>超期会话 <span class="sub">保留 ${keepDays} 天</span></h2>
${expired === '' ? empty('没有超期会话。') : `<div class="scrollx"><table><thead><tr><th>会话</th><th class="num">闲置</th><th class="num">体量</th></tr></thead><tbody>${expired}</tbody></table></div>`}
<h2>无主任务清单</h2>
${sidecars === '' ? empty('没有残留清单。') : `<div class="scrollx"><table><thead><tr><th>路径</th><th class="num">闲置</th><th class="num">体量</th></tr></thead><tbody>${sidecars}</tbody></table></div>`}
<div class="toolbar"><form method="post" action="/api/governance"><input type="hidden" name="scope" value="traces"><input type="hidden" name="keep" value="${q(keepDays)}">
<button class="danger" data-confirm="确认删除以上超期会话与无主清单？产物文件不受影响。">执行会话清理</button></form></div>
<h2>产物账实核对</h2>
${unlisted === '' ? empty('没有未入账文件。') : `<div class="scrollx"><table><thead><tr><th>路径</th><th class="num">体量</th></tr></thead><tbody>${unlisted}</tbody></table></div>`}
<div class="toolbar"><form method="post" action="/api/governance"><input type="hidden" name="scope" value="orphans"><input type="hidden" name="keep" value="${q(keepDays)}">
<button class="danger" data-confirm="确认删除以上未入账产物文件？账本行保留。">执行产物清理</button></form></div>${SCRIPT}`);
}

/** 文件查看页：按类型交给浏览器，文本/MD/docx 内联。查看类宽体。 */
export function fileViewPage(path: string, viewer: FileRow['viewer'], body?: FileViewBody): string {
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
  return layout(String(code), 'sessions', `<h1>${code}</h1><p>${esc(message)} <a href="/">返回工作台</a></p>`);
}

/** 渐进增强脚本：懒加载、轨道、批量、快捷键、确认对话框；无 JS 时页面仍完整可用。 */
const SCRIPT = `<script>
(function(){
var flash=function(t){var e=document.getElementById('flash');if(e){e.textContent=t;setTimeout(function(){e.textContent='';},3000);}};
// ① 运行表单：等待态 + 进度轮询 + 取消入口（等价终端 Ctrl+C）
var runTimer=null;
function watchRun(key,btn){
  if(runTimer){clearInterval(runTimer);}
  var tick=function(){
    fetch('/api/runs').then(function(r){return r.json();}).then(function(d){
      var found=null;
      for(var i=0;i<d.runs.length;i++){if(d.runs[i].key===key){found=d.runs[i];break;}}
      if(!found){if(runTimer){clearInterval(runTimer);runTimer=null;}return;}
      btn.disabled=false;btn.textContent='运行中 '+found.seconds+'s · 点此取消';
      btn.onclick=function(){
        if(!confirm('取消这一轮任务？已花掉的额度不回滚。'))return;
        btn.disabled=true;btn.textContent='取消中…';
        fetch('/api/runs/cancel',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key:key})});
      };
    }).catch(function(){});
  };
  runTimer=setInterval(tick,1200);tick();
}
document.querySelectorAll('form.runform').forEach(function(f){f.addEventListener('submit',function(){
  var b=f.querySelector('button.primary')||f.querySelector('button'),k=f.querySelector('[name=runKey]');
  if(k&&k.value==='__NEW__'){var sel=f.querySelector('select[name=profile]');k.value='new:'+(sel?sel.value:'default');}
  if(b){b.disabled=true;b.textContent='运行中…';if(k){watchRun(k.value,b);}}
});});
// ② 工具结果两段式懒加载
var slots=document.querySelectorAll('.tool-slot');
if('IntersectionObserver' in window && slots.length){
  var io=new IntersectionObserver(function(es){es.forEach(function(en){
    if(!en.isIntersecting){return;}io.unobserve(en.target);
    var el=en.target,pre=el.querySelector('pre'),ph=el.querySelector('.ph');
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
} else {slots.forEach(function(el){el.classList.add('nojs');});}
// ③ pill 展开 / 收起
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
// ④ 圆点轨道高亮
var qa=document.querySelectorAll('.msg.user'),links=document.querySelectorAll('.rail a');
if(qa.length&&'IntersectionObserver' in window){
  var rio=new IntersectionObserver(function(es){es.forEach(function(en){
    if(!en.isIntersecting){return;}
    links.forEach(function(a){a.classList.toggle('on',a.getAttribute('href')==='#'+en.target.id);});
  });},{rootMargin:'-42% 0px -52% 0px'});
  qa.forEach(function(el){rio.observe(el);});
}
// ⑤ 筛选下拉选即交
document.querySelectorAll('form.filter select').forEach(function(s){s.addEventListener('change',function(){s.form.submit();});});
// ⑥ 批量删除所选会话
var batch=document.getElementById('batch-remove');
if(batch){batch.addEventListener('click',function(){
  var ids=Array.prototype.slice.call(document.querySelectorAll('.pick:checked')).map(function(x){return x.value;});
  if(ids.length===0){flash('先勾选要删除的会话');return;}
  if(!confirm('删除所选 '+ids.length+' 个会话的记录与 todo 侧车？产物文件不受影响。'))return;
  batch.disabled=true;
  Promise.all(ids.map(function(id){
    return fetch('/api/s/'+encodeURIComponent(id)+'/remove',{method:'POST'}).then(function(r){return r.json();});
  })).then(function(rs){var ok=rs.filter(function(r){return r.ok;}).length;flash('已删除 '+ok+' / '+ids.length);setTimeout(function(){location.reload();},800);});
});}
// ⑦ 操作按钮
document.querySelectorAll('[data-act]').forEach(function(b){b.addEventListener('click',function(){
  var act=b.dataset.act;
  if(act==='copy'){navigator.clipboard.writeText(b.dataset.cmd).then(function(){flash('命令已复制');});return;}
  if(act==='clear-cache'){if(!confirm('清空全部响应缓存？'))return;
    fetch('/api/cache/clear',{method:'POST'}).then(function(r){return r.json();}).then(function(d){flash('已清空 '+d.removed+' 条');setTimeout(function(){location.reload();},600);});return;}
  if(act==='del-file'){if(!confirm('删除文件本体？账本行保留。'))return;
    fetch('/api/files/remove',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path:b.dataset.p})})
    .then(function(r){return r.json();}).then(function(d){if(d.ok){location.reload();}else{flash(d.error);}});return;}
  if(act==='del-cache'){if(!confirm('删除这条缓存？'))return;
    fetch('/api/cache/del',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key:b.dataset.key})})
    .then(function(r){return r.json();}).then(function(){location.reload();});return;}
  var sid=b.dataset.id;
  if(act==='rename'){var t=prompt('新标题',b.dataset.now);
    if(t===null||clean(t)===null){flash('标题无效');return;}
    fetch('/api/s/'+encodeURIComponent(sid)+'/rename',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:t})})
    .then(function(r){return r.json();}).then(function(d){if(d.ok){location.reload();}else{flash(d.error);}});return;}
  if(act==='remove'){if(!confirm('删除此会话的 trace 与 todo 侧车？产物不受影响。'))return;
    fetch('/api/s/'+encodeURIComponent(sid)+'/remove',{method:'POST'}).then(function(r){return r.json();}).then(function(d){if(d.ok){location.href='/';}else{flash(d.error);}});}
});});
// ⑧ 治理确认
document.querySelectorAll('[data-confirm]').forEach(function(b){b.addEventListener('click',function(e){
  if(!confirm(b.dataset.confirm)){e.preventDefault();}
});});
// ⑨ 快捷键：/ 聚焦搜索，? 帮助，Esc 退出
document.addEventListener('keydown',function(e){
  var tag=(e.target.tagName||'').toLowerCase();
  if(tag==='input'||tag==='textarea'||tag==='select'){if(e.key==='Escape'){e.target.blur();}return;}
  if(e.key==='/'){var s=document.querySelector('input[type=search]');if(s){e.preventDefault();s.focus();}}
  else if(e.key==='?'){e.preventDefault();location.href='/help';}
});
function clean(s){var t=s.replace(/[\\u0000-\\u001f\\u007f]/g,' ').replace(/\\s+/g,' ').trim();return t===''?null:t;}
})();
</script>`;
