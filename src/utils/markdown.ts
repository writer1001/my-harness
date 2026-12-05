/**
 * markdown.ts —— 终端 Markdown 渲染（只在写 stdout 的呈现边界生效）
 *
 * 内容层（Session/Message）与持久化层（Trace）始终存原始 Markdown；
 * 仅当正文要写往 stdout 且 stdout 连终端（isTTY）时才渲染。
 * 被重定向（`> file`）时原样透传 Markdown，保证文件内容是纯 Markdown。
 *
 * 渲染异常时降级为原样输出，并向 stderr 告警一次（不再重复告警）。
 */
import { Marked } from 'marked';
import { markedTerminal } from 'marked-terminal';
import { diag, stdoutStyle } from './logger.js';

const stdoutIsTTY = process.stdout.isTTY === true;

/**
 * 独立 marked 实例（不污染全局单例），配色并入 logger 调色板（cli 的规范：正文不上色，
 * 只有元素上色）：链接=teal+下划线，URL 注脚/表格边框/引用线=slate，行内代码=sky，
 * 删除=rose；标题只加粗——避免第三方默认色（cyan 链接等）与播报色系打架。
 * 非 TTY 下这些样式函数经 logger 门控自动恒等，重定向仍得纯 Markdown。
 */
const marked = new Marked();
marked.use(markedTerminal({
  heading: (t) => stdoutStyle.bold(t),
  firstHeading: (t) => stdoutStyle.bold(t),
  link: (t) => stdoutStyle.teal(stdoutStyle.underline(t)),
  href: (t) => stdoutStyle.slate(t),
  table: (t) => stdoutStyle.slate(t),
  blockquote: (t) => stdoutStyle.slate(t),
  codespan: (t) => stdoutStyle.sky(t),
  del: (t) => stdoutStyle.rose(t),
}));

let renderWarned = false;

/** 渲染失败时告警一次，之后静默降级。 */
function warnOnce(error: unknown): void {
  if (renderWarned) {return;}
  renderWarned = true;
  const reason = error instanceof Error ? error.message : String(error);
  diag('markdown', `Markdown 渲染失败，原样输出：${reason}`);
}

/**
 * 把一段完整 Markdown 渲染为终端文本（末尾无换行）。
 * 非 TTY 或渲染失败时原样返回输入。
 */
export function renderMarkdown(markdown: string): string {
  if (!stdoutIsTTY) {return markdown;}
  try {
    // 同步解析：marked-terminal 未启用 images，故 parse 返回 string 而非 Promise。
    return marked.parse(markdown, { async: false }).replace(/\n+$/, '');
  } catch (error: unknown) {
    warnOnce(error);
    return markdown;
  }
}

export interface MarkdownStreamRendererOptions {
  /** 是否启用切块渲染；默认取 stdout.isTTY。测试可强制开启。 */
  readonly enabled?: boolean;
  /** 块渲染函数；默认 renderMarkdown。测试可注入恒等函数以聚焦切块时机。 */
  readonly render?: (markdown: string) => string;
}

/**
 * 流式 Markdown 渲染器：把分块增量缓冲，仅在"块确定完整"时才渲染并输出，其余暂存；
 * 收尾由 flush() 冲刷剩余。块完成判定保守优先：段落以空行为界、代码围栏必须闭合。
 * 未启用的实例（非 TTY 默认）直接透传增量，flush 返回空串，保持原样 Markdown。
 */
export class MarkdownStreamRenderer {
  private readonly enabled: boolean;
  private readonly renderFn: (markdown: string) => string;
  private pending: string[] = [];   // 完整行、但所在块还没到边界的攒行区
  private tail = '';                // 最后一行没等到 \n 的部分
  private inFence = false;          // 当前是否在代码围栏内
  private fenceMarker = '';         // 开栏标记（``` 还是 ~~~），闭合必须同字符
  private first = true;             // 是否是首个输出块

  constructor(options: MarkdownStreamRendererOptions = {}) {
    this.enabled = options.enabled ?? stdoutIsTTY;
    this.renderFn = options.render ?? renderMarkdown;
  }

  /** 喂入一段增量，返回本次可确定的已渲染文本（可能为空串）。 */
  push(delta: string): string {
    if (!this.enabled) {return delta;}
    this.tail += delta;
    let out = '';
    for (;;) {
      const nl = this.tail.indexOf('\n');
      if (nl === -1) {break;}
      const line = this.tail.slice(0, nl);
      this.tail = this.tail.slice(nl + 1);
      out += this.scan(line);
    }
    return out;
  }

  /** 收尾：冲刷剩余（即便围栏未闭合，属异常截断），返回渲染文本。 */
  flush(): string {
    if (!this.enabled) {return '';}
    const lines = this.tail === '' ? this.pending : [...this.pending, this.tail];
    this.pending = [];
    this.tail = '';
    this.inFence = false;
    this.fenceMarker = '';
    return this.emit(lines);
  }

  /** 处理一行完整行。 */
  private scan(line: string): string {
    if (this.inFence) {
      this.pending.push(line);
      if (isFenceClose(line, this.fenceMarker)) {
        this.inFence = false;
        const block = this.pending;
        this.pending = [];
        return this.emit(block);
      }
      return '';
    }

    const marker = fenceMarkerOf(line);
    if (marker !== undefined) {
      // 先输出之前累积的段落块，再进入围栏。
      const out = this.emit(this.pending);
      this.pending = [line];
      this.inFence = true;
      this.fenceMarker = marker;
      return out;
    }

    if (line.trim() === '') {
      // 空行 = 段落边界：输出当前块。
      const block = this.pending;
      this.pending = [];
      return this.emit(block);
    }

    this.pending.push(line);
    return '';
  }

  /** 渲染一个块；首个块无前缀，后续块前补空行分隔。 */
  private emit(lines: readonly string[]): string {
    const block = lines.join('\n').trim();
    if (block === '') {return '';}
    const rendered = this.renderFn(block);
    const sep = this.first ? '' : '\n\n';
    this.first = false;
    return sep + rendered;
  }
}

/** 若一行是代码围栏起始行，返回围栏标记（``` 或 ~~~），否则 undefined。 */
function fenceMarkerOf(line: string): string | undefined {
  return /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
}

/** 判定一行是否为指定字符的围栏闭合行（整行仅标记 + 空白）。 */
function isFenceClose(line: string, marker: string): boolean {
  const ch = marker[0];
  if (ch === undefined) {return false;}
  return new RegExp(`^\\s*${ch}{3,}\\s*$`).test(line);
}
