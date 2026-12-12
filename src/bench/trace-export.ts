/**
 * trace-export.ts —— 平台轨迹行导出器（每行一个完整 JSON 对象的格式）
 *
 * 为什么不复用内部 trace JSONL：内部文件是审计史实（meta、usage、折叠水位都在里面，
 * 且首行是 origin 声明），平台要的是"对话过程"的最小形状（seq/turn/time/role）。
 * 两种消费者的字段纪律互相打架，各写各的文件比一份文件伺候两个上帝干净。
 *
 * 三条平台硬规则落在这里：
 * - 每行一个对象、无空行、至少一行（空历史兜底一条 user，保证可校验）；
 * - 不产出数组字段：Runner 把"内嵌数组"列为违规，arguments 里的数组一律摊平成字符串
 *   （对象允许、数组不允许——这是对平台规则最保守的满足方式）；
 * - seq 从 0 连续递增，turn 按 user 消息轮次计，time 毫秒时间戳。
 */
import type { Message, ToolCall } from '../types/index.js';
import { extractText } from '../core/agent-loop/index.js';
import { SUBMIT_CAPS, type TraceCaps } from './contract.js';

/** 平台轨迹行的两种形状（只写平台文档里出现的字段：这个文件逐行受校，未验证的键就是零分风险）。 */
export type BenchTraceLine =
  | { readonly seq: number; readonly turn: number; readonly time: number; readonly role: 'user' | 'assistant'; readonly content: string }
  | { readonly seq: number; readonly turn: number; readonly time: number; readonly role: 'tool'; readonly name: string; readonly arguments: Record<string, unknown>; readonly result: string };

/**
 * 数组摊平 + 参数限长：任意深度数组 → JSON 串（平台明令不得有内嵌数组）；对象递归；
 * 字符串按 argChars 截断并如实标注原始长度。
 * 参数侧必须限长：file-write 的 content 是**整份文件正文**，不设闸则轨迹单行可达几 MB——
 * 那是上传窗口维度的风险，不是美观问题。
 */
export function flattenValue(
  value: unknown, clean: (text: string) => string = (text) => text, argChars = Number.POSITIVE_INFINITY,
): unknown {
  if (Array.isArray(value)) {return JSON.stringify(value.map((item) => flattenValue(item, clean, argChars)));}
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, inner] of Object.entries(value)) {out[clean(key)] = flattenValue(inner, clean, argChars);}
    return out;
  }
  if (typeof value !== 'string') {return value;}
  return clip(clean(value), argChars, '参数已截断，原始长度');
}

/**
 * 会话窗口 → 平台轨迹行。
 * assistant 的调用行与其 tool 结果合并成一条 {role:"tool"} 行（平台示例即此形状）；
 * 找不到结果的孤儿调用不编行——宁缺毋谎（正常路径下循环必然补全配对，孤儿只可能来自损坏历史）。
 */
export function exportTraceLines(
  history: readonly Message[], fallbackUserText: string,
  clean: (text: string) => string = (text) => text, caps: TraceCaps = SUBMIT_CAPS,
): readonly BenchTraceLine[] {
  // tool 结果先按调用 id 建索引：助手消息里的每个调用要拼上对应结果才成行。
  const results = new Map<string, { content: string; time: number }>();
  for (const message of history) {
    if (message.role !== 'tool' || message.toolCallId === undefined) {continue;}
    const part = message.content[0];
    if (part !== undefined && part.type === 'tool_result') {results.set(message.toolCallId, { content: part.content, time: message.createdAt });}
  }

  const lines: BenchTraceLine[] = [];
  let turn = 0;
  for (const message of history) {
    const time = message.createdAt;
    switch (message.role) {
      case 'system':
        break; // 系统提示是框架配置不是对话事实，不进平台轨迹
      case 'user':
        turn += 1;
        lines.push({ seq: lines.length, turn, time, role: 'user', content: clean(extractText(message)) });
        break;
      case 'assistant': {
        lines.push({ seq: lines.length, turn: Math.max(turn, 1), time, role: 'assistant', content: clean(extractText(message)) });
        const calls: readonly ToolCall[] = message.toolCalls ?? [];
        for (const call of calls) {
          const result = results.get(call.id);
          if (result === undefined) {continue;}
          lines.push({
            seq: lines.length, turn: Math.max(turn, 1), time: result.time, role: 'tool',
            name: clean(call.name), arguments: flattenValue(call.arguments, clean, caps.argChars) as Record<string, unknown>,
            result: clip(clean(result.content), caps.resultChars, '结果已截断，原始长度'),
          });
        }
        break;
      }
      case 'tool':
        break; // 已并入 assistant 的调用行
      default:
        break;
    }
  }
  // 平台要求至少一行：一行都没有（理论上不可能——run 必发 user）时兜底一条，
  // 绝不为凑数发空文件——"空行/无行"都是 output_error。
  if (lines.length === 0) {
    lines.push({ seq: 0, turn: 1, time: Date.now(), role: 'user', content: clean(fallbackUserText) });
  }
  return lines;
}

/**
 * 截断并如实标注原始长度（码点数，不受代理对影响）。
 * max<=0 表示"这一档不要正文"，只留长度事实——收缩到最后一档时轨迹仍在描述发生过什么。
 */
export function clip(text: string, max: number, label: string): string {
  const chars = Array.from(text);
  if (max <= 0) {return chars.length === 0 ? '' : `…（${label} ${chars.length} 字符，内容未提交）`;}
  if (chars.length <= max) {return text;}
  const notice = `…（${label} ${chars.length} 字符）`;
  return chars.slice(0, Math.max(0, max - Array.from(notice).length)).join('') + notice;
}
