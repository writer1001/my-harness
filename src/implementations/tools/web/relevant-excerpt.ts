/**
 * relevant-excerpt.ts —— 按关键词从长文中摘取相关句子
 *
 * 解决的问题：整页正文每轮整窗重发，输入 token 随轮数接近平方增长；模型其实只关心
 * 其中与题目相关的两三句。本模块按调用方给的 focus 词打分，挑出最相关的若干句，
 * 按原文顺序拼回，压到指定字符预算内。
 *
 * 这是通用文本处理，不认识题目、不含任何题面词汇。作为可选模式挂在 web-fetch 上：
 * 要精确原文时用默认的 find/offset 全文窗口，要压成本时传 focus 走这里。
 */

/** focus 省略时的默认字符预算：约等于 ds-harness 评测里的摘录量级。 */
const DEFAULT_MAX_CHARS = 1_200;
/** 最多选多少句：再多就退化成全文了。 */
const MAX_SENTENCES = 20;

/** 按中英文句末标点与换行切句，保留原文顺序。 */
function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？.!?])\s*|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '');
}

/** 把 focus 拆成有区分度的词元：中英文标点与空白作界，单字不参与（噪音太大）。 */
function tokenize(focus: string): string[] {
  const parts = focus.toLowerCase()
    .split(/[\s,，、;；:：()（）[\]【】"'“”‘’/\\|+-]+/)
    .filter((term) => term.length >= 2);
  const full = focus.toLowerCase().trim();
  if (full.length >= 2) {parts.push(full);}
  return [...new Set(parts)];
}

/** 句子的相关性分：命中 focus 词元 +2，含数字 +1，像标题/列表项 +1。 */
function scoreSentence(sentence: string, terms: readonly string[]): number {
  const lower = sentence.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (lower.includes(term)) {score += 2;}
  }
  // 数字与日期往往是题目真正要的值，即使 focus 没写全也要留一线机会。
  if (/\d/.test(sentence)) {score += 1;}
  if (/^(#|\d+[.)、]|[-*]\s)/.test(sentence)) {score += 1;}
  return score;
}

function cap(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

/**
 * 取与 focus 最相关的句子；focus 空或一句都不命中时退回截前 maxChars 字符。
 *
 * @param text - 已提取的正文全文。
 * @param focus - 需要的关键词、人名、数字或日期。
 * @param maxChars - 输出字符预算，缺省 1200。
 */
export function extractRelevant(text: string, focus: string | undefined, maxChars = DEFAULT_MAX_CHARS): string {
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (normalized === '' || maxChars <= 0) {return '';}
  const focusText = focus?.trim() ?? '';
  if (focusText === '') {return cap(normalized, maxChars);}

  const terms = tokenize(focusText);
  const scored = splitSentences(normalized).map((sentence, index) => ({
    sentence, index, score: scoreSentence(sentence, terms),
  }));
  // 先按分数挑，再按原文顺序排回：摘录不能打乱正文的先后逻辑。
  const chosen = scored
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, MAX_SENTENCES)
    .sort((left, right) => left.index - right.index);

  let output = '';
  for (const item of chosen) {
    if (output.length + item.sentence.length + 1 > maxChars) {continue;}
    output += `${output === '' ? '' : ' '}${item.sentence}`;
  }
  return output.trim() === '' ? cap(normalized, maxChars) : output.trim();
}
