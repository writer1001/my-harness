import { describe, expect, it } from 'vitest';
import { extractReadableText } from '../src/implementations/tools/web/fetch-tool.js';

describe('extractReadableText', () => {
  it('从网页提取正文并去除脚本', () => {
    const paragraphs = Array.from({ length: 6 }, (_, i) =>
      `<p>这是正文第 ${i + 1} 段，包含一些关键事实与细节描述，用于验证正文提取的准确性。</p>`,
    ).join('');

    const html = [
      '<html><head><title>示例文章</title></head><body>',
      '<nav>首页 关于 联系</nav>',
      '<script>var x = "脚本内容不应出现";</script>',
      `<article><h1>测试标题</h1>${paragraphs}</article>`,
      '<footer>版权</footer></body></html>',
    ].join('');

    const text = extractReadableText(html);
    expect(text).toContain('测试标题');
    expect(text).toContain('这是正文第 1 段');
    expect(text).not.toContain('脚本内容不应出现');
  });
});
