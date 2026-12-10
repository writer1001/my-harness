/**
 * text-patch.ts —— 文本补丁的纯逻辑（不含任何 IO）
 *
 * 为什么单独一层：定位替换是 file-edit 最容易出错的地方，而它的正确性完全可以用字符串
 * 进出参测干净，不必碰文件系统。IO 留在工具里，这里只做判定与报告。
 *
 * 核心纪律是**唯一匹配**：命中 0 次与命中多次都算失败，绝不"改第一处"。理由是这两种情形
 * 都会让模型以为改动落在它想的位置，而实际落在别处——静默改错比拒改危险得多。失败时报
 * 出可用信息（行数、出现位置、样例），让模型下一轮能自己修正。
 */

export type PatchMode = 'replace' | 'append';

export interface PatchRequest {
  readonly mode: PatchMode;
  /** replace 必填：要在原文中唯一定位的片段。 */
  readonly oldString?: string;
  /** replace 的替换内容；append 的追加内容。 */
  readonly newString: string;
}

export type PatchOutcome =
  | { readonly ok: true; readonly text: string; readonly report: string }
  | { readonly ok: false; readonly error: string };

/** 给模型看的上下文行数（改动处前后各这么多行）。 */
const CONTEXT_LINES = 2;
/** 未命中时附的开头样例行数：够它判断自己是不是拿错了版本。 */
const HEAD_SAMPLE_LINES = 3;
/** 歧义时最多报几个出现位置。 */
const MAX_HITS_REPORTED = 4;

export function applyPatch(original: string, request: PatchRequest): PatchOutcome {
  if (request.mode === 'append') {return appendText(original, request.newString);}
  return replaceOnce(original, request.oldString ?? '', request.newString);
}

function appendText(original: string, addition: string): PatchOutcome {
  if (addition === '') {return { ok: false, error: 'Invalid arguments: append 模式下 new_string 不能为空' };}
  // 接缝处恰好一个换行：原文末尾多几个空行或没有换行都不影响结果形状。
  const seam = original === '' || original.endsWith('\n') ? '' : '\n';
  const trimmedOriginal = original.endsWith('\n') ? original.replace(/\n+$/, '\n') : original;
  const body = addition.replace(/^\n+/, '');
  const text = `${trimmedOriginal}${seam}${body}${body.endsWith('\n') ? '' : '\n'}`;
  const added = countLines(body);
  return { ok: true, text, report: `已追加 ${added} 行到文件末尾（原 ${countLines(original)} 行 → 现 ${countLines(text)} 行）` };
}

function replaceOnce(original: string, oldString: string, newString: string): PatchOutcome {
  if (oldString === '') {
    return { ok: false, error: 'Invalid arguments: replace 模式下 old_string 不能为空（要新建文件请用 file-write，要在末尾加请用 mode=append）' };
  }
  if (oldString === newString) {return { ok: false, error: 'Invalid arguments: old_string 与 new_string 完全相同，这一改不会改变任何东西' };}

  // 第一遍按原文精确匹配；不中再做行尾归一化（本仓大量文件是 CRLF，模型给的片段几乎总用 \n）。
  const direct = locate(original, oldString);
  if (direct.length !== 1) {
    const crlf = tryCrlfMatch(original, oldString, newString);
    if (crlf !== undefined) {return crlf;}
  }

  if (direct.length === 0) {
    const lines = original.split('\n');
    const sample = lines.slice(0, HEAD_SAMPLE_LINES).join('\n').replace(/\r/g, '');
    return {
      ok: false,
      error: `未找到 old_string（文件共 ${lines.length} 行）。开头若干行是：\n---\n${sample}\n---\n`
        + '先用 file-read 取到当前原文，再逐字复制要替换的片段（注意缩进与空行）',
    };
  }
  if (direct.length > 1) {
    const where = direct.slice(0, MAX_HITS_REPORTED).map((offset) => `第 ${lineAt(original, offset)} 行`).join('、');
    const more = direct.length > MAX_HITS_REPORTED ? `…共 ${direct.length} 处` : '';
    return {
      ok: false,
      error: `old_string 出现了 ${direct.length} 次，无法确定要改哪一处（命中位置：${where}${more}）。`
        + '请扩大 old_string 的范围，把前后各一两行一起带上，直到它在全文中唯一',
    };
  }

  const offset = direct[0] ?? 0;
  const text = original.slice(0, offset) + newString + original.slice(offset + oldString.length);
  return { ok: true, text, report: replaceReport(original, text, offset, oldString, newString) };
}

/**
 * 行尾归一化重试：把请求里的 \n 换成文件实际使用的 \r\n 再找一次。
 *
 * 这一步不是可省的体贴：本仓的 README 与多数源文件是 CRLF，模型提交的 old_string 来自
 * 它自己看到的文本（换行显示为 \n），不归一化就会永远"未找到"，然后模型开始用 append 或
 * 整篇重写来绕过——那才是真正会毁掉文件的操作。写回时保留原行尾，不顺手统一全文。
 */
function tryCrlfMatch(original: string, oldString: string, newString: string): PatchOutcome | undefined {
  if (!original.includes('\r\n') || oldString.includes('\r')) {return undefined;}
  const needle = oldString.replace(/\n/g, '\r\n');
  const replacement = newString.includes('\r') ? newString : newString.replace(/\n/g, '\r\n');
  const hits = locate(original, needle);
  if (hits.length !== 1) {return undefined;}
  const offset = hits[0] ?? 0;
  const text = original.slice(0, offset) + replacement + original.slice(offset + needle.length);
  return { ok: true, text, report: `${replaceReport(original, text, offset, needle, replacement)}（原文行尾为 CRLF，已按 CRLF 匹配，未改动其它行的行尾）` };
}

/** 所有非重叠出现位置的字节偏移。用 indexOf 循环而不是 split：split 会把整个文件复制成数组。 */
function locate(haystack: string, needle: string): number[] {
  const hits: number[] = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) {return hits;}
    hits.push(at);
    from = at + Math.max(1, needle.length);
  }
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === '\n') {line += 1;}
  }
  return line;
}

function countLines(text: string): number {
  if (text === '') {return 0;}
  return text.replace(/\r\n/g, '\n').split('\n').length - (text.endsWith('\n') || text.endsWith('\r') ? 1 : 0);
}

/**
 * 改动摘要：行号区间 + 前后各若干行的上下文。
 * 让模型无需再发一次 file-read 就能确认"改在了对的地方"——这是 file-edit 相对整篇重写的
 * 全部价值所在，摘要不实用就会被退回 file-write 老路。
 */
function replaceReport(before: string, after: string, offset: number, oldString: string, newString: string): string {
  const fromLine = lineAt(before, offset);
  const removedLines = countLines(oldString);
  const addedLines = countLines(newString);
  const span = removedLines > 1 ? `${fromLine}-${fromLine + removedLines - 1}` : String(fromLine);
  const shape = addedLines === 0
    ? `删除 ${removedLines} 行`
    : addedLines === removedLines
      ? `改写 ${removedLines} 行`
      : `${removedLines} 行 → ${addedLines} 行`;

  const lines = after.replace(/\r\n/g, '\n').split('\n');
  const start = Math.max(0, fromLine - 1 - CONTEXT_LINES);
  const end = Math.min(lines.length, fromLine + addedLines + CONTEXT_LINES);
  const window = lines.slice(start, end).map((line, i) => {
    const no = start + i + 1;
    const mark = no >= fromLine && no < fromLine + Math.max(addedLines, 1) ? '>' : ' ';
    return `${mark} ${String(no).padStart(4)} | ${line.slice(0, 200)}`;
  }).join('\n');

  return `已替换第 ${span} 行（${shape}）。改动处上下文：\n${window}`;
}
