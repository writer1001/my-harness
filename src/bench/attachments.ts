/**
 * attachments.ts —— 附件链接脱敏：轨迹与答案里只留附件编号
 *
 * 平台文档明写："轨迹中只保留附件编号，省略带签名的链接。"题面给的图片与文件链接是
 * **带签名的短期 URL**（实测形如 `https://…aliyuncs.com/…?Expires=…&Signature=…`），
 * 把它们原样写进交卷轨迹有两个问题：一是违约（文档要求的形状），二是把一条仍然有效的
 * 访问凭据式链接交到上传通道里。上一轮的真实轨迹就是这么交上去的。
 *
 * 只处理**题面自己给过的那些 URL**，不按"看着像签名参数"猜：猜错会把模型自己找来的
 * 来源链接也抹掉，而来源链接是答案的证据，必须留在轨迹里。
 */

/** 一条附件：markdown 里的显示名（题面写的"附件 1"）与它的原始 URL。 */
interface Attachment {
  readonly label: string;
  readonly url: string;
}

/**
 * 从题面原文提取附件表。顺序即编号顺序，同一 URL 只记一次。
 * 图片（`![]()`）与普通链接都收：文档把两种都当作附件形态给出。
 */
function collect(promptText: string): readonly Attachment[] {
  const out: Attachment[] = [];
  const seen = new Set<string>();
  let index = 0;
  for (const match of promptText.matchAll(/!?\[([^\]\n]*)\]\(<?(https?:\/\/[^\s<>)]+)>?\)/gi)) {
    const url = match[2];
    if (url === undefined || seen.has(url)) {continue;}
    index += 1;
    const alt = (match[1] ?? '').trim();
    seen.add(url);
    out.push({ label: alt === '' ? `附件 ${index}` : alt, url });
  }
  return out;
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 附件链接的遮蔽器。count=0 时 apply 是恒等函数（没附件就不折腾文本）。 */
export interface AttachmentMask {
  readonly count: number;
  readonly apply: (text: string) => string;
}

export function attachmentMask(promptText: string): AttachmentMask {
  const items = collect(promptText);
  if (items.length === 0) {return { count: 0, apply: (text) => text };}
  // 先长后短：URL 互为前缀时（同一对象的不同签名参数），短的那条先把长的切碎。
  const byLength = [...items].sort((a, b) => b.url.length - a.url.length);
  return {
    count: items.length,
    apply: (text: string): string => {
      let out = text;
      for (const item of byLength) {
        // ① 整段 markdown 结构塌缩成编号：![附件 1](url) / [附件 1](url) → 附件 1
        out = out.replace(new RegExp(`!?\\[([^\\]\\n]*)\\]\\(<?${escapeRe(item.url)}>?\\)`, 'gi'),
          (_m, alt: string) => (alt.trim() === '' ? item.label : alt.trim()));
        // ② 裸出现的 URL（模型自己抄在正文里、或工具参数与结果里）换成编号
        out = out.split(item.url).join(item.label);
      }
      return out;
    },
  };
}
