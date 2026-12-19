/**
 * turn-view.ts —— 运行过程的终端播报（stderr，纯呈现层）
 *
 * 消费 AgentLoop 的结构化事件，渲染成"每轮一行、工具行缩进挂靠"的进度视图：
 * 轮次号、模型耗时与 token、每个工具的参数摘要（搜索词/域名/文件名）、用时与体量。
 * 约定：只用缩进层级与颜色区分结构，不加框线字符以应对终端宽度可变、自动换行时
 * 对齐用的装饰字符碎；颜色在管道/重定向场景由 logger 的 isTTY 门控自动退化为纯文本。
 * 配色语义（颜色必须携带语义、每行 ≤3 色、正文与数据永不上色）定义在 `utils/logger`
 * 调色板处，本文件与其它呈现面（panel/views）都按那份语义表取色，不各自另立约定。
 */
import type { AgentEvent, AgentRunResult } from '../core/agent-loop/index.js';
import { cacheHitText, cacheWriteText, formatCount, formatTokens } from '../utils/format.js';
import { stderrStyle, writeLine } from '../utils/logger.js';
import type { ToolCallArguments } from '../types/index.js';

/** 错误摘要最大宽度。 */
const ERROR_MAX = 90;

export interface TurnViewer {
  onEvent(event: AgentEvent): void;
  /** 非事件来源的过程说明（如上下文压缩），并入同一视觉体系。 */
  note(text: string): void;
  /** 收尾总结行：轮次/工具数/总用时/总 token 或失败原因。 */
  finish(result: AgentRunResult, elapsedMs: number): void;
}

/**
 * @param preBreak 写行前的协调钩子：若 stdout 正开着未收尾的流式正文，先补换行——
 * stderr 播报不得挤进答案末行（两流交织由呈现组统一处置）。默认空操作。
 */
export function createTurnViewer(preBreak: () => void = () => {}): TurnViewer {
  const line = (text: string): void => { preBreak(); writeLine(text); };
  /** tool-start 与 tool-result 按序成对出现（循环内串行执行），单槽配对即可。 */
  let pending: { name: string; label: string; start: number } | undefined;

  return {
    onEvent(event: AgentEvent): void {
      if (event.type === 'llm-done') {
        const hit = cacheHitText(event.usage);
        const written = cacheWriteText(event.usage);
        const tokens = event.usage !== undefined
          ? ` ${stderrStyle.slate(`↑${formatTokens(event.usage.promptTokens)} ↓${formatTokens(event.usage.completionTokens)}`)}`
            + (hit !== undefined ? ` ${stderrStyle.teal(hit)}` : '')
            + (written !== undefined ? ` ${stderrStyle.slate(written)}` : '')
          : '';
        const outcome = event.toolCallCount > 0
          ? stderrStyle.sky(`${event.toolCallCount} 个工具调用`)
          : stderrStyle.green('最终回答');
        line(`${stderrStyle.teal(`▸ 轮 ${event.turn}`)}${tokens} ${stderrStyle.slate(fmtMs(event.ms))} ${outcome}`);
        return;
      }
      if (event.type === 'tool-start') {
        pending = { name: event.name, label: formatToolLabel(event.name, event.args), start: Date.now() };
        return;
      }
      // tool-result
      const info = pending?.name === event.name ? pending : undefined;
      pending = undefined;
      const label = info?.label ?? '';
      const ms = event.ms > 0 ? event.ms : (info !== undefined ? Date.now() - info.start : 0);
      const mark = event.ok ? stderrStyle.green('✓') : stderrStyle.rose('✗');
      const size = event.ok && event.chars > 0 ? ` ${stderrStyle.slate(formatCount(event.chars))}` : '';
      // 工具名是播报主角（sky+粗）；参数摘要不上色——暖色只留给警告，日常行里不出现橙黄。
      const head = `  ${stderrStyle.sky(stderrStyle.bold(event.name))}${label !== '' ? ` ${label}` : ''}`
        + ` ${stderrStyle.slate(fmtMs(ms))} ${mark}${size}`;
      line(!event.ok && event.error !== undefined
        ? `${head} ${stderrStyle.rose(truncate(event.error, ERROR_MAX))}`
        : head);
    },

    note(text: string): void {
      line(`${stderrStyle.orchid('· 上下文')} ${stderrStyle.bold(stderrStyle.slate(text))}`);
    },

    finish(result: AgentRunResult, elapsedMs: number): void {
      line(summaryLine(result, elapsedMs));
    },
  };
}

/**
 * 静默 viewer：子代理的过程播报无处可放（父轮的 stderr 正被自己的进度占据），
 * 所以子运行只收集不输出。事实仍全部进了子会话的 trace，事后可查。
 */
export function createSilentViewer(): TurnViewer {
  return { onEvent: () => {}, note: () => {}, finish: () => {} };
}

/** 总结行（导出便于单测）：收敛绿、轮次上限琥珀、失败玫红、取消注脚蓝；数据段注脚蓝。 */
export function summaryLine(result: AgentRunResult, elapsedMs: number): string {
  const stats = `${result.turns} 轮 · ${result.toolCallsCount} 次工具 · ${fmtMs(elapsedMs)}`
    + (result.usage !== undefined
      ? ` · ↑${formatTokens(result.usage.promptTokens)} ↓${formatTokens(result.usage.completionTokens)}`
      : '');
  // 收束窗内交的回答（轮次到顶或只剩预留窗）不能与"自己答完了"同色：前者意味着证据没收齐。
  const icon = result.finishReason === 'stop'
    ? (result.finalized === true ? stderrStyle.amber('✓ 完成（收束窗内作答）') : stderrStyle.green('✓ 完成'))
    : result.finishReason === 'max_turns' ? stderrStyle.amber('⚠ 轮次上限')
      : result.finishReason === 'cancelled' ? stderrStyle.slate('⊘ 已取消')
        : result.finishReason === 'budget' ? stderrStyle.amber('◷ 工作预算用尽')
          : result.finishReason === 'unknown' ? stderrStyle.amber('? 结束原因未知（端点未报 finish_reason）')
            : result.finishReason === 'finalized_failed' ? stderrStyle.amber('✗ 收束失败（预算到点且收束调用未取回）')
              : stderrStyle.rose('✗ 失败');
  const line = `${icon} ${stderrStyle.slate(stats)}`;
  return result.finishReason === 'error' && result.error !== undefined
    ? `${line} ${stderrStyle.rose(truncate(result.error, ERROR_MAX))}`
    : line;
}

/**
 * 工具参数摘要：按工具名取"最能说明在干什么"的那一项。
 * args 来自模型、形状不可信——全部经字符串安全提取，取不到就返回空。
 */
export function formatToolLabel(name: string, args: ToolCallArguments): string {
  const text = (key: string): string | undefined => {
    const value = args[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  switch (name) {
    case 'web-search': return quote(text('query') ?? '');
    case 'web-fetch': return host(text('url'));
    case 'web-render': return `${host(text('url'))}${text('mode') !== undefined && text('mode') !== 'text' ? ` ${text('mode')}` : ''}`;
    case 'web-crawl':
    case 'site-crawl': return `${host(text('url'))}${text('mode') !== undefined ? ` ${text('mode')}` : ''}`;
    case 'file-download': return host(text('url'));
    case 'media-download': return host(text('url'));
    case 'bulk-fetch': return text('list_file') ?? '';
    case 'shell': return quote(truncate((text('command') ?? '').split('\n')[0] ?? '', 40));
    case 'file-write':
    case 'file-read':
    case 'file-info':
    case 'document-read':
    case 'input-read': return text('filename') ?? '';
    case 'list-dir': return text('path') ?? '.';
    case 'search-file': return quote(text('query') ?? '');
    case 'todo-write': {
      const todos = args['todos'];
      return Array.isArray(todos) ? `${todos.length} 项` : '';
    }
    default: {
      const first = Object.values(args).find((v): v is string => typeof v === 'string' && v !== '');
      return first !== undefined ? truncate(first, 30) : '';
    }
  }
}

/** URL → 域名（带首段路径更有辨识度时也只留域名，控制宽度）；坏 URL 原样截断。 */
function host(url: string | undefined): string {
  if (url === undefined) {return '';}
  try {
    return new URL(url).hostname;
  } catch {
    return truncate(url, 30);
  }
}

function quote(text: string): string {return text === '' ? '' : `“${truncate(text, 40)}”`;}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

function fmtMs(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}
