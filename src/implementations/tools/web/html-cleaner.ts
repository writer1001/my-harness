/**
 * html-cleaner.ts —— HTML → 可读纯文本
 *
 * 定位是"尽力而为的内容提取器"，不是解析器。目的：省 token，把网页正文压出来。
 * 三步：整块丢弃 → 去标签/注释 + 解实体 → 合并空白。
 */
const DROPPED_ELEMENTS = ['script', 'style', 'head', 'noscript', 'template']; // 整棵子树都不含正文

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

export function cleanHtml(html: string): string {
  let text = html;

  // ① 整块丢弃：把不含正文的元素整棵子树替换成空格（非贪婪 + 忽略大小写）。
  for (const tag of DROPPED_ELEMENTS) {
    text = text.replace(
      new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'),
      ' ',
    );
  }

  // ② 去皮：删注释 → 删所有标签 → 解实体。
  text = text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(
      /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
      (match, entity: string) => decodeEntity(match, entity),
    );

  // ③ 收尾：连续空白合并成单个空格，两端 trim。
  return text.replace(/\s+/g, ' ').trim();
}

/** 解码单个实体：十六进制数字 / 十进制数字 / 命名实体，未知则原样保留。 */
function decodeEntity(match: string, entity: string): string {
  if (entity.startsWith('#x') || entity.startsWith('#X')) {
    return String.fromCodePoint(Number.parseInt(entity.slice(2), 16)); // &#x3C; → 60
  }
  if (entity.startsWith('#')) {
    return String.fromCodePoint(Number.parseInt(entity.slice(1), 10)); // &#60; → 60
  }
  return NAMED_ENTITIES[entity.toLowerCase()] ?? match; // 未知命名实体不破坏原文
}
