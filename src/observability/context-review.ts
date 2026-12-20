/**
 * context-review.ts —— 上下文构成的离线体检
 *
 * 从 append-only 的 trace 记录反推"钱和窗口花在哪"，是缓存遥测（cachedTokens）落地后
 * 自然长出来的那一层：终端 `dsh trace review` 与面板时间线页共用这里的一把尺，避免
 * 同一份日志在三处出现三种算法。
 *
 * 口径（有意固定，改动前先看这里）：
 * - 一切长度都是**字符数**（string.length，UTF-16 码元），不是字节；图片引用不计。
 * - chars 覆盖 run.messages 全部片段的**对话体积**：文本、工具结果与工具调用参数。
 *   它不含系统提示与工具表——那两项只在 promptAudit 里有指纹，不进本口径。
 * - 重复占比只统计完全相同的 text / tool_result 内容串：同串出现 n 次，重复量记
 *   (n-1) × 长度。tool_calls 参数不参与（几乎不重复，且序列化开销大），故该占比偏保守。
 * - folds 是各 run 末次投影**真折叠**的 toolCallId 数之和（水位口径），不是折叠事件总数；
 *   预览裁剪（未到折叠年龄但超上限）不计入。
 * - compact 的 usage 计入总用量（摘要调用也要花钱），但摘要正文不重复计入 chars
 *   ——它属于重放时生成的窗口，不在 run.messages 里。
 * - records 是续跑时 readTraceFile 必须逐行解析的记录条数：D8 的 O(n) 读放大仪表，
 *   先测再建，不在没有证据时引入快照层。
 * - dropped 是读取时被跳过的行数（由调用方从 reader 的计数传来，本模块不读盘）：
 *   它把"续跑后对话变短"从无从察觉变成可报，与 records 同属审计面，不进 chars 口径。
 */
import type { Message, TokenUsage } from '../types/index.js';
import type { TraceRecord } from '../trace/recorder.js';
import { COMPACT_EVENT } from '../trace/recorder.js';
import { mergeUsage } from '../utils/usage.js';
import { cacheHitText, formatCount, formatTokens } from '../utils/format.js';

export interface DroppedLines {
  readonly malformed: number;   // JSON 就读不出来（写了一半、被截断）
  readonly invalid: number;     // 能读但不是合法记录（缺字段、类型未知）
}

export interface ContextReview {
  readonly records: number;         // trace 记录总条数（含 meta）
  readonly runs: number;
  readonly compactions: number;
  readonly folds: number;           // 各 run 末次投影折叠水位之和
  readonly messages: number;
  readonly chars: number;
  readonly toolChars: number;
  readonly toolShare: number;       // 0..1
  readonly duplicateChars: number;
  readonly duplicateShare: number;  // 0..1
  readonly largestMessageChars: number;
  readonly usage?: TokenUsage;      // run + compact 用量合并
  readonly hitRate?: number;        // cachedTokens / promptTokens，缺席≠0
  /** 被跳过的损坏行；全零时不填（缺席表示"没有损坏"，不是"没数"）。 */
  readonly dropped?: DroppedLines;
}

/**
 * 一条消息 sent 给模型的字符数：文本、工具结果与图片按各自正文长度，工具调用参数按顶层
 * `message.toolCalls` 序列化长度（content 里没有 tool_calls part——那是从未被创建的
 * 变体，旧口径整份漏算了工具调用参数）。`image_url` 只存远程地址，不计。
 * `image_data` 的 base64 是每轮实发载荷，必须计入——它是最大的成本项，漏算会让体检表
 * 看不见最贵的开销。
 */
function messageCharsOf(message: Message): number {
  let total = 0;
  for (const part of message.content) {
    if (part.type === 'text') {total += part.text.length;}
    else if (part.type === 'tool_result') {total += part.content.length;}
    else if (part.type === 'image_data') {total += part.data.length;}
  }
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    total += JSON.stringify(message.toolCalls).length;
  }
  return total;
}

function share(part: number, whole: number): number {
  return whole > 0 ? Math.min(1, part / whole) : 0;
}

/** 体检的可选补充信息：只有读盘方知道的计数，不改变其余口径的纯函数性质。 */
export interface ReviewOptions {
  readonly dropped?: DroppedLines;
}

/** 纯函数：一份日志进，一份指标出。不读盘、不写盘、不依赖时钟。 */
export function reviewContext(records: readonly TraceRecord[], options: ReviewOptions = {}): ContextReview {
  let runs = 0;
  let compactions = 0;
  let folds = 0;
  let messages = 0;
  let chars = 0;
  let toolChars = 0;
  let largestMessageChars = 0;
  let usage: TokenUsage | undefined;
  const seen = new Map<string, number>();

  for (const record of records) {
    if (record.type === 'meta') {continue;}
    if (record.type === COMPACT_EVENT) {
      compactions += 1;
      usage = mergeUsage(usage, record.usage);
      continue;
    }
    if (record.type === 'run') {
      runs += 1;
      folds += record.folded?.length ?? 0;
      usage = mergeUsage(usage, record.usage);
    }
    for (const message of record.type === 'context' ? [record.message] : record.messages) {
      messages += 1;
      const messageChars = messageCharsOf(message);
      for (const part of message.content) {
        if (part.type === 'text' || part.type === 'tool_result') {
          const s = part.type === 'text' ? part.text : part.content;
          if (s !== '') {seen.set(s, (seen.get(s) ?? 0) + 1);}
        }
      }
      chars += messageChars;
      if (message.role === 'tool') {toolChars += messageChars;}
      if (messageChars > largestMessageChars) {largestMessageChars = messageChars;}
    }
  }

  let duplicateChars = 0;
  for (const [text, count] of seen) {
    if (count > 1) {duplicateChars += (count - 1) * text.length;}
  }
  const hitRate = usage?.cachedTokens !== undefined && usage !== undefined && usage.promptTokens > 0
    ? usage.cachedTokens / usage.promptTokens
    : undefined;

  return {
    records: records.length,
    runs, compactions, folds, messages, chars, toolChars,
    toolShare: share(toolChars, chars),
    duplicateChars,
    duplicateShare: share(duplicateChars, chars),
    largestMessageChars,
    ...(usage !== undefined ? { usage } : {}),
    ...(hitRate !== undefined ? { hitRate } : {}),
    ...(droppedTotal(options.dropped) > 0 ? { dropped: options.dropped } : {}),
  };
}

function droppedTotal(dropped: DroppedLines | undefined): number {
  return dropped === undefined ? 0 : dropped.malformed + dropped.invalid;
}

function pct(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

/**
 * 呈现用的标签/值对：CLI 与面板共用，新增指标只需改这里。
 * 缓存命中行沿用 cacheHitText 的口径，缺席时整行不出现（不显示"0%"这种伪造值）。
 */
export function contextReviewRows(review: ContextReview): readonly (readonly [string, string])[] {
  const hit = cacheHitText(review.usage);
  const rows: Array<[string, string]> = [
    ['运行 / 压缩', `${formatCount(review.runs)} / ${formatCount(review.compactions)}`],
    ['消息 / 字符', `${formatCount(review.messages)} 条 / ${formatCount(review.chars)} 字符`],
    ['工具结果占比', `${pct(review.toolShare)} (${formatCount(review.toolChars)} 字符)`],
    ['重复内容占比', `${pct(review.duplicateShare)} (${formatCount(review.duplicateChars)} 字符)`],
    ['最大单条消息', `${formatCount(review.largestMessageChars)} 字符`],
    ['投影折叠水位', `${formatCount(review.folds)} 个调用`],
    ['提示 / 生成 token', review.usage !== undefined
      ? `↑${formatTokens(review.usage.promptTokens)} ↓${formatTokens(review.usage.completionTokens)}`
      : '无'],
  ];
  if (hit !== undefined) {rows.push(['前缀缓存', hit]);}
  // 体检表用"标签/值"结构，值与终端共用 formatTokens 和同一字段，不另立算法。
  const created = review.usage?.cacheCreationTokens;
  if (created !== undefined && created > 0) {rows.push(['缓存写入', `${formatTokens(created)} token`]);}
  rows.push(['续跑重放', `${formatCount(review.records)} 条记录需逐行解析`]);
  // 损坏行只在真有的时候出现：常态下不占一行，免得把"没有损坏"读成"未统计"。
  const dropped = review.dropped;
  if (dropped !== undefined) {
    rows.push(['损坏记录', `${formatCount(dropped.malformed + dropped.invalid)} 行被跳过`
      + `（JSON 坏行 ${dropped.malformed} · 形状不合 ${dropped.invalid}）——续跑可能缺少这段历史`]);
  }
  return rows;
}
