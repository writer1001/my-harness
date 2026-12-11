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
import type { Message, TokenUsage, ToolCall } from '../types/index.js';
import { extractText } from '../core/agent-loop/index.js';

/** 平台轨迹行的两种形状（spec 只给了这两型，其余键一律不出现）。 */
export type BenchTraceLine = { readonly usage?: TokenUsage } & (
  | { readonly seq: number; readonly turn: number; readonly time: number; readonly role: 'user' | 'assistant'; readonly content: string }
  | { readonly seq: number; readonly turn: number; readonly time: number; readonly role: 'tool'; readonly name: string; readonly arguments: Record<string, unknown>; readonly result: string });

/** 数组摊平：任意深度的数组 → JSON 串；对象递归；标量原样。 */
export function flattenValue(value: unknown, clean: (text: string) => string = (text) => text): unknown {
  if (Array.isArray(value)) {return JSON.stringify(value.map((item) => flattenValue(item, clean)));}
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, inner] of Object.entries(value)) {out[clean(key)] = flattenValue(inner, clean);}
    return out;
  }
  return typeof value === 'string' ? clean(value) : value;
}

/**
 * 会话窗口 → 平台轨迹行。
 * assistant 的调用行与其 tool 结果合并成一条 {role:"tool"} 行（平台示例即此形状）；
 * 找不到结果的孤儿调用不编行——宁缺毋谎（正常路径下循环必然补全配对，孤儿只可能来自损坏历史）。
 */
export function exportTraceLines(history: readonly Message[], fallbackUserText: string, usage?: TokenUsage, clean: (text: string) => string = (text) => text): readonly BenchTraceLine[] {
  // tool 结果先按调用 id 建索引：助手消息里的每个调用要拼上对应结果才成行。
  const results = new Map<string, string>();
  for (const message of history) {
    if (message.role !== 'tool' || message.toolCallId === undefined) {continue;}
    const part = message.content[0];
    if (part !== undefined && part.type === 'tool_result') {results.set(message.toolCallId, part.content);}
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
            seq: lines.length, turn: Math.max(turn, 1), time, role: 'tool',
            name: clean(call.name), arguments: flattenValue(call.arguments, clean) as Record<string, unknown>, result: clipResult(clean(result), Array.from(result).length),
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
  const last = lines.at(-1);
  if (usage !== undefined && last !== undefined) {lines[lines.length - 1] = { ...last, usage };}
  return lines;
}

/** Cap includes the notice; count Unicode code points without cutting a surrogate pair. */
function clipResult(result: string, originalLength: number): string {
  if (result.length <= 4000) {return result;}
  const chars = Array.from(result);
  if (chars.length <= 4000) {return result;}
  const notice = `…（已截断，原始长度 ${originalLength} 字符）`;
  return chars.slice(0, 4000 - notice.length).join('') + notice;
}
