/**
 * fold.ts —— 发送期投影：旧工具结果折叠为 stub（只影响"发给模型的那份"）
 *
 * 解决的问题：模型接口无状态，每轮整窗重发；工具结果全文一旦驻留窗口，就会在其后每一轮
 * 重复计费，累计输入随轮数接近平方增长（背景与对照数据见 docs/measurements.md）。
 * 本模块把"第 K 轮之前的大体积工具结果"替换成 stub（元信息+首段引文+重取指引），
 * 全文仍留在 Session 与 Trace（真源不动），且重取路径有缓存兜底（web 类零网络）。
 *
 * 三条纪律：
 * 1. **纯函数 + 确定性**：stub 是原消息的确定性函数（不含时钟/随机量），
 *    同一历史在任何进程投影出同一字节——跨进程 continue 的前缀因此天然对齐，
 *    DeepSeek 前缀缓存只会在"新鲜窗口边界"处分叉（每轮恰好推进一轮的量）。
 * 2. **不可变**：绝不改动传入数组或其消息；折叠产生新数组、新消息对象。
 * 3. **只动 tool_result 正文**：role/toolCallId/part 类型原样保留（wire 合法），
 *    user/assistant/system 骨架永不折叠（推理连续性全靠它，且它们很便宜）。
 *
 * 新鲜度语义：`freshTurns` = 保留全文的最近 assistant 轮数（1 = 最新一轮工具结果
 * 全文可见——模型正等它，必须全；再旧才折）。`freshTurns <= 0` = 关闭投影（恒等）。
 * 小结果（< FOLD_MIN_CHARS）不折：stub 自己也可能比原文长，且小碎片不值得破坏连贯。
 */
import type { Message, ToolCall } from '../../types/index.js';

/** 低于此字符数的工具结果不折叠（stub 含 200 字引文，折小结果得不偿失）。 */
export const FOLD_MIN_CHARS = 1_500;
/** stub 里保留的原文开头长度。 */
const HEAD_CHARS = 200;

export interface FoldPlan {
  /** 发给模型的投影历史（未折叠条目与原数组同引用）。 */
  readonly messages: readonly Message[];
  /** 本次投影中被折叠的工具调用 id（落 trace run 事件作"模型所见"水位）。 */
  readonly foldedIds: readonly string[];
}

/** 按工具名分级"如何重取"——诚实承诺：只有入本地缓存的才说"重发即命中"。 */
function reacquireHint(name: string): string {
  switch (name) {
    case 'web-fetch':
      return '重发同一 web-fetch 走本地缓存（0 网络）；读中段传 offset';
    case 'web-search':
      return '重发同查询走本地缓存';
    case 'site-crawl':
      return '各页已入本地缓存：用 web-fetch 按 URL 单页重取';
    case 'web-render':
      return '动态页未留存：重发将重开浏览器（约 1 秒）';
    case 'web-crawl':
      return '云端结果未留存本地：重跑耗 Tavily 额度——关键清单应已提炼进回答';
    case 'file-download':
    case 'media-download':
    case 'bulk-fetch':
    case 'file-write':
      return '产物已落盘（见调用参数/回报路径）：用 file-info / file-read 检视';
    case 'file-read':
    case 'input-read':
    case 'list-dir':
    case 'search-file':
    case 'file-info':
      return '源文件在仓库内，可用同名工具重读';
    case 'document-read':
      return '可用 page_from/page_to（PDF）或 offset 分段重读';
    case 'shell':
      return '命令输出不缓存；如仍需要可重跑（注意副作用），结论应已写入回答/产物';
    case 'todo-write':
      return '清单以最新一次提交为准';
    default:
      return '结果未自动留存；关键结论应已写入后续回答或产物';
  }
}

/** 单条工具结果 → stub 文本。参数摘要取自原始调用记录（骨架仍在历史里）。 */
function buildStub(name: string, args: Readonly<Record<string, unknown>>, content: string, isError: boolean): string {
  const head = content.replace(/\s+/g, ' ').slice(0, HEAD_CHARS);
  const argsText = JSON.stringify(args);
  const clippedArgs = argsText.length > 160 ? `${argsText.slice(0, 160)}…` : argsText;
  return `[已折叠] ${name} 结果（${content.length} 字符${isError ? ' · 失败' : ''}）`
    + `｜参数 ${clippedArgs}｜开头「${head}${content.length > HEAD_CHARS ? '…' : ''}」`
    + `｜${reacquireHint(name)}`;
}

/**
 * 投影：返回"发给模型的窗口 + 本次折叠的 id 清单"。
 * 年龄以 assistant 轮为尺：tool 消息属于它前面最近的 assistant 消息那一轮；
 * 当前轮 = assistant 计数 + 1。age > freshTurns 才折（age 从 1 起算——刚回来的
 * 工具结果 age=1，freshTurns=1 时保全文，符合"模型正等这份结果"的语义）。
 */
export function projectForModel(history: readonly Message[], freshTurns: number): FoldPlan {
  if (freshTurns <= 0 || history.length === 0) {
    return { messages: history, foldedIds: [] };
  }
  // 第一遍：toolCallId → {name, args}（供 stub 引参数与分级提示）。
  const calls = new Map<string, ToolCall>();
  let assistantTurns = 0;
  for (const message of history) {
    if (message.role === 'assistant') {
      assistantTurns += 1;
      for (const call of message.toolCalls ?? []) {calls.set(call.id, call);}
    }
  }
  const currentTurn = assistantTurns + 1;

  const out: Message[] = [];
  const foldedIds: string[] = [];
  let turn = 0;
  for (const message of history) {
    if (message.role === 'assistant') {turn += 1;}
    if (message.role !== 'tool' || message.toolCallId === undefined) {
      out.push(message);
      continue;
    }
    const call = calls.get(message.toolCallId);
    const part = message.content.find((p) => p.type === 'tool_result');
    // 找不到调用记录/结果片段（理论不该发生）或太年轻/太小：原样保留。
    if (call === undefined || part?.type !== 'tool_result'
      || currentTurn - turn <= freshTurns || part.content.length < FOLD_MIN_CHARS) {
      out.push(message);
      continue;
    }
    const stub = buildStub(call.name, call.arguments, part.content, part.isError);
    out.push({
      ...message,
      content: message.content.map((p) => (p.type === 'tool_result' ? { ...p, content: stub } : p)),
    });
    foldedIds.push(message.toolCallId);
  }
  return { messages: out, foldedIds };
}
