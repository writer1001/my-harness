/**
 * fold.ts —— 发送期投影：旧工具结果折叠为 stub，只影响"发给模型的那份"。
 *
 * 解决的问题：模型接口无状态，每轮整窗重发；工具结果全文驻留窗口，就会在其后
 * 每一轮重复计费，累计输入随轮数接近平方增长（实测见 docs/measurements.md）。
 * 本模块把超出新鲜窗口的大体积结果替换成 stub（元信息＋引文＋重取指引）；
 * 全文仍留在 Session 与 Trace，重取路径由 RETENTION 表保证。
 *
 * 确定性、不可变、只动 tool_result 正文这三条纪律的理由与后果，源头在 AGENTS.md
 * 不变量；登记表的覆盖由 test/fold.test.ts 执法。本文件只实现规则，不复述规则。
 */
import type { Message, ToolCall } from '../../types/index.js';
import { createMessage } from '../../implementations/session/index.js';

/** 低于此字符数不折：stub 自带 HEAD_CHARS 字引文。 */
export const FOLD_MIN_CHARS = 1_500;
/** stub 引文保留的原文开头长度（失败结果会同量保留结尾）。 */
const HEAD_CHARS = 200;

/** 重取分级：语义见 LEVEL_MULTIPLIER 注释。 */
export type RetentionLevel = 'cached' | 'on-disk' | 'costly' | 'lost';

export interface Retention {
  readonly level: RetentionLevel;
  readonly hint: string;   // stub 里的重取指引（与策略同表，杜绝口径分叉）
}

/**
 * 分级 → 窗口倍率。cached/on-disk 的全文可无损取回（缓存命中/本地读），按正常窗口折；
 * costly 重跑耗额度、有副作用或要重开浏览器，双倍窗口才折——先给模型把结论写进
 * 回答的时间，也避免它看不见结果就盲重取；lost 无处可回，永不折。
 */
const LEVEL_MULTIPLIER: Record<RetentionLevel, number> = {
  cached: 1, 'on-disk': 1, costly: 2, lost: Number.POSITIVE_INFINITY,
};

/**
 * 工具名 → 重取分级 + 指引。新工具接入必须在此登记，覆盖由 test/fold.test.ts 断言。
 * 指引描述的是**折叠时刻的策略**，不是对未来的保证：缓存有 TTL 与淘汰，
 * 几小时后"走本地缓存"可能已不成立——措辞按策略写，确定性靠 stub 字节不变。
 * 工具侧要保证策略兑现得了："cached" 的前提是结果真进了 ResponseCache。
 */
export const RETENTION: Readonly<Record<string, Retention>> = {
  'web-fetch':  { level: 'cached',  hint: '缓存未淘汰时重发同一 web-fetch 走本地缓存（0 网络）；找事实传 find，读后文传 offset' },
  'web-search': { level: 'cached',  hint: '缓存未淘汰时重发同查询走本地缓存' },
  'site-crawl': { level: 'cached',  hint: '各页当时已入本地缓存：可用 web-fetch 按 URL 单页重取（未淘汰才免网络）' },
  'file-download':  { level: 'on-disk', hint: '产物已落盘（见调用参数/回报路径）：用 file-info / file-read 检视' },
  'media-download': { level: 'on-disk', hint: '产物已落盘（见调用参数/回报路径）：用 file-info / file-read 检视' },
  'bulk-fetch':     { level: 'on-disk', hint: '产物已落盘（见调用参数/回报路径）：用 file-info / file-read 检视' },
  'file-write':     { level: 'on-disk', hint: '产物已落盘（见调用参数/回报路径）：用 file-info / file-read 检视' },
  'file-read':    { level: 'on-disk', hint: '源文件在仓库内，可用同名工具重读' },
  'image-view':   { level: 'on-disk', hint: '图片文件在仓库内，可用同名工具重新看图' },
  'platform-extract': { level: 'costly', hint: '平台页面元数据未入本地缓存：重发会重请站点（可能遇 502 或登录墙）；关键信息应已记进回答' },
  'input-read':   { level: 'on-disk', hint: '源文件在仓库内，可用同名工具重读' },
  'list-dir':     { level: 'on-disk', hint: '源文件在仓库内，可用同名工具重读' },
  'search-file':  { level: 'on-disk', hint: '源文件在仓库内，可用同名工具重读' },
  'file-info':    { level: 'on-disk', hint: '源文件在仓库内，可用同名工具重读' },
  'document-read': { level: 'on-disk', hint: '源文件在仓库内：可用 page_from/page_to（PDF）或 offset 分段重读' },
  'web-render': { level: 'costly', hint: '动态页未留存：重发将重开浏览器（约 1 秒），页面可能已变' },
  'web-crawl':  { level: 'costly', hint: '云端结果未留存本地：重跑耗额度——关键清单应已提炼进回答' },
  'shell':      { level: 'costly', hint: '命令输出不缓存；如仍需要可重跑（注意副作用），结论应已写入回答/产物' },
  'bilibili':   { level: 'costly', hint: '站点接口结果不入本地缓存：重发会重请 B 站（有风控可能）；关键信息应已记进回答或笔记' },
  // task 归 costly 而不是 lost：子会话已独立落盘（traces/<子id>.jsonl），折叠后仍有
  // 本地读的回取路径，不是真丢了；但重跑要重花额度且不续用同一子会话，所以双倍窗口才折。
  'task':       { level: 'costly', hint: '子代理的最终结论；重发 task 会重跑并重花额度（不会续用同一子会话），需要过程细节可按回报里的子会话 ID 读 traces/<id>.jsonl' },
  // 本仓文件类工具的结果都是"盘上有东西"：改动与命中都能靠重读/重扫再现，走正常窗口。
  'file-edit':      { level: 'on-disk', hint: '文件改动已落盘：用 file-read 重读确认，或搜 traces 里的本轮记录' },
  'search-content': { level: 'on-disk', hint: '重发同查询会重扫本地文件（零网络，但比缓存慢）；关键位置应已写进回答' },
  'memory-write':   { level: 'on-disk', hint: '记忆已落盘：按回报里的路径 file-read 该文件，或等下次装配进索引' },
  'todo-write': { level: 'lost', hint: '清单以最新一次提交为准' },
};

/** 未登记工具（外部插件等）的保守兜底：按 costly 延长后折，指引如实说"不保证"。 */
const UNKNOWN_RETENTION: Retention = {
  level: 'costly',
  hint: '结果留存级别未登记，不保证重发可取回；关键结论请写入回答或产物',
};

/** 查分级（含指引）；导出供覆盖测试与面板展示复用。 */
export function retentionOf(name: string): Retention {
  return RETENTION[name] ?? UNKNOWN_RETENTION;
}

export interface FoldPlan {
  /** 折叠产生的新消息（投影用）；未折叠条目与原数组同引用。 */
  readonly messages: readonly Message[];
  /** 本次投影中被折叠的工具调用 id（落 trace run 事件作"模型所见"水位）。 */
  readonly foldedIds: readonly string[];
}

/**
 * 单条工具结果 → stub。stub 的全部输入都是原消息的固有属性（name/args/content/
 * isError），不含任何时钟或随机量——这是确定性纪律的执法点：同一历史在任何进程
 * 投影出同一字节，continue 重放与前缀缓存对齐都靠这一条。
 * 失败结果首尾各留一段：报错关键行（栈回溯、编译错误的具体一行）常埋在长输出尾部，
 * 只留开头会恰好丢掉最有用那句。
 */
function buildStub(name: string, args: Readonly<Record<string, unknown>>, content: string, isError: boolean): string {
  const flat = content.replace(/\s+/g, ' ');
  const head = flat.slice(0, HEAD_CHARS);
  const argsText = JSON.stringify(args);
  const clippedArgs = argsText.length > 160 ? `${argsText.slice(0, 160)}…` : argsText;
  const quote = isError
    ? `开头「${head}」…结尾「${flat.slice(-HEAD_CHARS)}」`
    : `开头「${head}${content.length > HEAD_CHARS ? '…' : ''}」`;
  return `[已折叠] ${name} 结果（${content.length} 字符${isError ? ' · 失败' : ''}）`
    + `｜参数 ${clippedArgs}｜${quote}`
    + `｜${retentionOf(name).hint}`;
}

/** 角色级发送视图选项（装配经 AgentLoopOptions.toolProjection 注入）。 */
export interface ToolProjectionOptions {
  /** costly 级窗口倍率的覆盖值；省略时用表内定值。 */
  readonly costlyMultiplier?: number;
  /** 逐工具的预览上限：未到折叠年龄但超上限的结果，保首尾、省中段（见分支内注释）。 */
  readonly previewChars?: Readonly<Record<string, number>>;
}

/**
 * 返回"发给模型的窗口 + 本次折叠的 id 清单"。
 *
 * 年龄以 assistant 轮为尺：tool 消息属于它前面最近的 assistant 那一轮，age 从 1 起算
 * ——刚回来的工具结果 age=1，freshTurns=1 时保全文，符合"模型正等这份结果"的语义。
 * 有效窗口 = freshTurns × 分级倍率，失败结果再 ×2；lost 级为无穷。
 *
 * 工具图片附件（metadata.kind='tool-image'，role='user'）与对应 tool 结果同尺折叠：
 * base64 图片离开新鲜窗口后折成一句回取指引，避免后续每一轮完整重发数百万字符。
 *
 * 不可变执法点：绝不改动传入数组或其消息，折叠产生新数组、新消息对象；
 * 只动 tool_result 正文与 tool-image 片段，role/toolCallId/结构原样保留（wire 合法性）。
 */
export function projectForModel(history: readonly Message[], freshTurns: number, options: ToolProjectionOptions = {}): FoldPlan {
  if ((freshTurns <= 0 && options.previewChars === undefined) || history.length === 0) {
    return { messages: history, foldedIds: [] };
  }
  // 第一遍：数 assistant 轮，并建 toolCallId → 调用记录的映射（stub 要引参数、查分级要名字）。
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
    // 工具图片附件：与对应 tool 结果同尺折叠，离开新鲜窗口后只留回取指引。
    if (message.role === 'user' && message.metadata?.['kind'] === 'tool-image') {
      const toolCallId = message.metadata['toolCallId'];
      const hasImage = message.content.some((p) => p.type === 'image_data');
      const call = typeof toolCallId === 'string' ? calls.get(toolCallId) : undefined;
      const level = call !== undefined ? retentionOf(call.name).level : 'on-disk';
      const multiplier = level === 'costly' ? options.costlyMultiplier ?? LEVEL_MULTIPLIER.costly : LEVEL_MULTIPLIER[level];
      const fold = freshTurns > 0 && level !== 'lost' && hasImage && currentTurn - turn > freshTurns * multiplier;
      if (fold) {
        const hint = call !== undefined ? retentionOf(call.name).hint : '图片文件在仓库内，可用 image-view 重新看图';
        out.push(createMessage({
          role: 'user', content: `[已折叠] 工具返回的图片附件已查看；${hint}`,
          metadata: { ...message.metadata, foldedImage: true },
        }));
        if (typeof toolCallId === 'string') {foldedIds.push(toolCallId);}
      } else {
        out.push(message);
      }
      continue;
    }
    if (message.role !== 'tool' || message.toolCallId === undefined) {
      out.push(message);
      continue;
    }
    const call = calls.get(message.toolCallId);
    const part = message.content.find((p) => p.type === 'tool_result');
    // 找不到调用记录/结果片段（理论不该发生）：原样保留。
    if (call === undefined || part?.type !== 'tool_result') {
      out.push(message);
      continue;
    }
    const level = retentionOf(call.name).level;
    const multiplier = level === 'costly' ? options.costlyMultiplier ?? LEVEL_MULTIPLIER.costly : LEVEL_MULTIPLIER[level];
    let window = freshTurns * multiplier;
    if (part.isError) {window *= 2;}
    // 太年轻 / 太小 / lost 级 / 失败延长后仍新鲜：保留全文。
    const fold = freshTurns > 0 && currentTurn - turn > window && part.content.length >= FOLD_MIN_CHARS;
    const previews = options.previewChars;
    const cap = previews !== undefined && Object.hasOwn(previews, call.name) ? previews[call.name] : undefined;
    let stub: string;
    if (fold) {
      stub = buildStub(call.name, call.arguments, part.content, part.isError);
    } else if (level !== 'lost' && cap !== undefined && part.content.length > cap) {
      // 预览裁剪（未到折叠年龄但超上限）：保首尾、省中段——来源引用与最终结论/报错
      // 常分别在两端，只砍尾部会把结论砍掉。lost 级不参与：它没有"折了还能回取"的前提。
      const tail = Math.floor(cap / 4);
      stub = `${part.content.slice(0, cap - tail)}\n[模型预览省略中段，原始 ${part.content.length} 字符]\n${part.content.slice(-tail)}`;
    } else {
      out.push(message);
      continue;
    }
    out.push({...message,
      content: message.content.map((p) => (p.type === 'tool_result' ? { ...p, content: stub } : p)),
    });
    // 只登记真折叠：预览裁剪是另一种水位（原文仍在会话里），context-review 的 folds 口径
    // 数的是折叠，不能把预览也算进去。
    if (fold) {foldedIds.push(message.toolCallId);}
  }
  return { messages: out, foldedIds };
}
