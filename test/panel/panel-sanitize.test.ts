/**
 * panel-sanitize.test.ts —— 呈现层净化的单元口径
 *
 * 面板把"被爬来的文本"和"模型复述的文本"渲染成 HTML，而面板本身有写接口且同源。
 * 这里钉住三件事：原始标签只能以可见文本出现、伪协议链接不进 href、围栏内容不受牵连。
 * 端到端一侧见 panel.test.ts（CSP 头、文件路由）。
 */
import { describe, expect, it } from 'vitest';
import { escapeHtml, renderMarkdown, safeHref } from '../../src/panel/sanitize.js';

describe('safeHref', () => {
  it('放行 http(s)/mailto/锚点/站内路径/白名单相对路径', () => {
    for (const url of ['https://a.test/x', 'http://a.test', 'mailto:a@b.test', '#q1', '/files', 'output/text/a.md', 'input/x.png']) {
      expect(safeHref(url), url).toBe(url);
    }
  });

  it('拒绝伪协议，含控制符与空白的拆写', () => {
    for (const url of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', ' javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>', 'vbscript:x', 'blob:http://x/1', 'file:///etc/passwd', 'about:blank']) {
      expect(safeHref(url), url).toBeUndefined();
    }
    expect(safeHref('')).toBeUndefined();
    expect(safeHref(undefined)).toBeUndefined();
  });

  it('未知相对写法与外部文件路径不放行', () => {
    expect(safeHref('src/main.ts')).toBeUndefined();
    expect(safeHref('../config.json')).toBeUndefined();
  });

  it('协议相对写法不是站内路径（回归：//host 与 /\\host 会被解析成外部主机）', () => {
    for (const url of ['//evil.test/x', '//evil.test', '/\\evil.test/x', '///evil.test', '/\t/evil.test']) {
      expect(safeHref(url), url).toBeUndefined();
    }
    expect(safeHref('/files')).toBe('/files');            // 真站内路径不误伤
    expect(safeHref('/api/file?p=output%2Fa.png')).toBe('/api/file?p=output%2Fa.png');
  });

  it('渲染时伪协议相对链接退化为纯文本，不留可点的 href', () => {
    const out = renderMarkdown('[点我](//evil.test/phish) [站内](/files)');
    expect(out).not.toContain('href="//evil.test');
    expect(out).toContain('点我');
    expect(out).toContain('href="/files"');
  });
});

describe('renderMarkdown', () => {
  it('块级与行内 HTML 一律转义为可见文本，不产生可执行标签', () => {
    const out = renderMarkdown('<script>alert(1)</script>\n\n正文 <img src="x" onerror="alert(2)"> 与 <b onclick=3>粗</b>');
    // 标签以字面形式保留（审阅要看得到模型写了什么），但不能是**活标签**。
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(out).not.toContain('<script');
    expect(out).not.toMatch(/<(img|b)\b/i);
    expect(out).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/i);   // 带事件属性的活标签
  });

  it('iframe/form/svg 等注入面同样只剩字面文本', () => {
    const out = renderMarkdown('<iframe src="//evil"></iframe>\n<form action="/api/config"><input name=x></form>\n<svg><animate attributeName="href" values="javascript:alert(1)"/></svg>');
    expect(out).toContain('&lt;iframe');
    expect(out).not.toMatch(/<(iframe|form|svg|input)\b/i);
    expect(out).not.toMatch(/\baction="\//i);                 // 转义后是 action=&quot;…
  });

  it('链接与图片的伪协议降级为文本，正常链接保留并补 rel', () => {
    const out = renderMarkdown('[坏](javascript:alert(1)) [好](https://a.test/x) ![图](https://y.test/i.png) ![坏图](data:text/html,x)');
    expect(out).not.toMatch(/href="javascript/i);
    expect(out).not.toMatch(/src="data:/i);
    expect(out).toContain('坏');                             // 链接文字仍在，跳转没了
    expect(out).toContain('<a href="https://a.test/x" rel="noopener noreferrer">好</a>');
    expect(out).toContain('<img src="https://y.test/i.png"');
  });

  it('常规 markdown 结构与代码围栏内容不受净化牵连', () => {
    const out = renderMarkdown('## 标题\n\n- 列表 **粗** _斜_\n\n| A |\n|---|\n| 1 |\n\n> 引用\n\n```ts\nconst s = "<script>x</script>";\n```');
    expect(out).toContain('<h2>标题</h2>');
    expect(out).toContain('<strong>粗</strong>');
    expect(out).toContain('<table>');
    expect(out).toContain('<blockquote>');
    expect(out).toContain('<code class="language-ts">');
    expect(out).toContain('&lt;script&gt;x&lt;/script&gt;'); // 围栏内本就被 marked 转义
  });
});

describe('escapeHtml', () => {
  it('转义 & < > "', () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  });
  it('单引号也转义（属性用单引号包住时，漏它就是属性闭合口子）', () => {
    expect(escapeHtml("it's <b>'x'</b>")).toBe('it&#39;s &lt;b&gt;&#39;x&#39;&lt;/b&gt;');
  });
});
