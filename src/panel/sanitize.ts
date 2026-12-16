/**
 * sanitize.ts —— 面板呈现层的 HTML 净化（不可信文本 → 不可执行文本）
 *
 * 为什么必须在这一层：网页正文、缓存条目、助手回答都可能原样携带 HTML 标签——模型会复述
 * 抓到的页面片段，被投毒的页面也能直接产出一段 `<img onerror=…>`。marked 默认**透传**
 * Markdown 里的原始 HTML，而面板与写接口（改名/删除/清缓存/跑任务）同源，
 * 于是"打开一页会话"就能升级成"以你的身份改配置、删文件"。
 *
 * 三道闸（都收敛在本文件，调用方不得再各自渲染）：
 * 1. 原始 HTML（块级与行内共用 renderer.html）转义成**可见文本**：面板是审阅器，
 *    标签应当被看见而非被执行；代码围栏内容本就由 marked 转义，语法高亮不受影响。
 * 2. 链接与图片走协议白名单（safeHref）：先剥控制符与空白再判前缀（防 `java\tscript:`
 *    这类拆写），并拒掉 `//host` 与 `/\host` 两种协议相对写法；不可信者降级为纯文本/alt
 *    ——保留信息，丢弃行为。
 * 3. views.layout 的 CSP 兜底：前两道万一漏，也送不出站、加载不进外部脚本。
 */
import { Marked } from 'marked';
import type { Tokens } from 'marked';

/**
 * HTML 文本与属性值通用转义（& < > " '）。
 *
 * 单引号必须一起转：模板里属性有用单引号包住的写法，漏掉它等于给属性闭合留了口子。
 * 转义只此一份实现——视图层曾自带一份同名的，两处一改一漏，"三道闸都收敛在本文件"就成了假话。
 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** 剥掉控制符与空白后再判协议：`JaVa\tScRiPt:` 之类写法同样落网。 */
const UNSAFE_SCHEME = /^(?:javascript|data|vbscript|blob|file|about):/;

/**
 * 可放进 href/src 的值：http(s)/mailto、页内锚点、站内绝对路径、白名单顶层的相对路径。
 * 返回 undefined 表示不可信，调用方须降级为纯文本（宁缺链接，不留行为）。
 *
 * 斜杠开头的写法要再切一刀：`//evil.test` 与 `/\evil.test` 看着像站内路径，实际是**协议相对 URL**
 * ——WHATWG 解析把反斜杠当斜杠，所以 `/\host` 与 `//host` 等价；控制符在解析前就被删掉，伪装的斜杠开头同样要防。CSP 拦不住用户
 * 点击后的顶层导航（`navigate-to` 无浏览器支持），所以这条只能在生成时拒掉：面板渲染的是抓来的
 * 与模型复述的文本，一个伪装成站内路径的外链就是现成的钓鱼入口。
 */
export function safeHref(raw: string | null | undefined): string | undefined {
  const value = (raw ?? '').trim();
  if (value === '') {return undefined;}
  // 判定必须作用在"浏览器真正解析的那串字符"上：URL 解析器会先删掉串内的制表符、换行与回车，
  // 拿原串判前缀就会漏掉 `/[Tab]/evil.test` 这类写法——我们看见的是站内路径，浏览器看见的是
  // `//evil.test`。剥完再判，判不过的一律降级，宁可少一个链接。
  const probe = value.replace(/[\u0000-\u0020\u007f]/g, '').toLowerCase();
  if (UNSAFE_SCHEME.test(probe)) {return undefined;}
  if (/^(?:https?:|mailto:)/.test(probe)) {return value;}
  if (probe.startsWith('#')) {return value;}
  // 斜杠开头只认"单斜杠 + 非斜杠非反斜杠"：`//h`、`/\h`、`///h` 都会解析成外部主机 h。
  if (probe.startsWith('/')) {return /^\/(?![/\\])/.test(probe) ? value : undefined;}
  return /^(?:output|input|docs|profiles)\//.test(probe) ? value : undefined;
}

/** 面板专用 marked 实例：与终端渲染（utils/markdown 的 markedTerminal）主题与口径互不牵连。 */
const webMarked = new Marked();
webMarked.use({
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag): string {
      return escapeHtml(text);
    },
    link({ href, title, text, tokens }: Tokens.Link): string {
      const label = tokens !== undefined && tokens.length > 0
        ? String(this.parser.parseInline(tokens))
        : escapeHtml(text);
      const url = safeHref(href);
      if (url === undefined) {return label;}
      const tip = title !== null && title !== undefined ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(url)}"${tip} rel="noopener noreferrer">${label}</a>`;
    },
    image({ href, text }: Tokens.Image): string {
      const url = safeHref(href);
      if (url === undefined) {return escapeHtml(text);}
      return `<img src="${escapeHtml(url)}" alt="${escapeHtml(text)}" loading="lazy">`;
    },
  },
});

/** Markdown → 可安全注入页面的 HTML（面板唯一渲染入口；不要再直接 import marked）。 */
export function renderMarkdown(markdown: string): string {
  return String(webMarked.parse(markdown, { async: false }));
}
