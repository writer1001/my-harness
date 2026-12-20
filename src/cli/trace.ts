/**
 * trace.ts —— `dsh trace` 子命令（list / show / rename / remove）
 *
 * 只读文件与追加 meta，不碰配置，不需要 API Key（traceDir 由 --outputdir 给，
 * 默认 'traces'）。rename/remove 走统一的 resolveTraceTarget 定位纪律：
 * ID 优先于标题；标题歧义（多个会话同名）一律拒绝并列出候选 ID——
 * 宁可让用户多打一次 ID，不可静默操作错对象。
 * remove 免确认直删（开发期决议）：连带删 todo 侧车，**不碰 output/ 产物**
 * （trace 是历史，产物是答案，生命周期不同）。
 */
import type { CliParseResult } from './parse-args.js';
import type { Message } from '../types/index.js';
import type { TraceRecord } from '../trace/recorder.js';
import { DEFAULT_TRACE_DIR, listTraces, readTraceRecords, resolveTraceTarget, type TraceListEntry } from '../trace/reader.js';
import { TraceRecorder } from '../trace/recorder.js';
import { displayWidth, padDisplay } from '../utils/display.js';
import { cacheHitText, cacheWriteText } from '../utils/format.js';
import { contextReviewRows, reviewContext, type ReviewOptions } from '../observability/context-review.js';
import { renderMarkdown } from '../utils/markdown.js';
import { cleanTitle, TITLE_MAX_WIDTH } from '../app/title.js';
import { extractText } from '../core/agent-loop/index.js';
import { stdoutStyle, writeAnswer, writeError } from '../utils/logger.js';

type TraceParse = Extract<CliParseResult, { type: 'trace' }>;

/** 定位成功的最小结果（reader 的 kind:'id' 分支）。 */
interface Located { readonly sessionId: string; readonly filePath: string }

export async function runTraceCommand(parsed: TraceParse): Promise<void> {
  const outputDir = parsed.outputDir ?? DEFAULT_TRACE_DIR;
  switch (parsed.action) {
    case 'list': {
      const entries = await listTraces(outputDir);
      if (entries.length === 0) {
        writeAnswer('（没有 trace 记录）');
        return;
      }
      writeAnswer(listTable(entries));
      return;
    }
    case 'show': {
      const hit = await locate(parsed.target, outputDir);
      if (hit === undefined) {return;}
      try {
        const { records, malformed, invalid } = await readTraceRecords(hit.filePath);
        writeAnswer(formatRecords(records));
        reportDropped(malformed, invalid);
      } catch (error: unknown) {
        writeError(`读取 trace 失败：${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
      return;
    }
    case 'review': {
      const hit = await locate(parsed.target, outputDir);
      if (hit === undefined) {return;}
      try {
        const { records, malformed, invalid } = await readTraceRecords(hit.filePath);
        writeAnswer(formatContextReview(records, { dropped: { malformed, invalid } }));
      } catch (error: unknown) {
        writeError(`读取 trace 失败：${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
      return;
    }
    case 'rename': {
      const hit = await locate(parsed.target, outputDir);
      if (hit === undefined) {return;}
      const title = cleanTitle(parsed.newTitle);
      if (title === undefined) {
        writeError('新标题不能为空（或只含空白/引号）。');
        process.exitCode = 1;
        return;
      }
      if (displayWidth(title) > TITLE_MAX_WIDTH) {
        writeError(`新标题超出显示宽 ${TITLE_MAX_WIDTH} 列（当前 ${displayWidth(title)}）。`);
        process.exitCode = 1;
        return;
      }
      const recorder = new TraceRecorder({ outputDir });
      await recorder.appendTitle(hit.sessionId, title, 'manual');
      writeAnswer(`已改名 → ${stdoutStyle.orchid(`“${title}”`)} ${stdoutStyle.slate(`(会话 ${hit.sessionId})`)}`);
      return;
    }
    case 'remove': {
      const recorder = new TraceRecorder({ outputDir });
      let failed = 0;
      for (const target of parsed.targets) {
        const hit = await locate(target, outputDir);
        if (hit === undefined) {failed += 1; continue;}
        await recorder.removeTrace(hit.sessionId);
        writeAnswer(`已删除 ${stdoutStyle.orchid(target)} ${stdoutStyle.slate('(trace 与 todo 侧车；output/ 产物保留)')}`);
      }
      if (failed > 0) {process.exitCode = 1;}
      return;
    }
    default: {
      // 可辨识联合穷尽；到达即分发 bug。
      const exhaustive: never = parsed;
      writeError(`内部错误：未知的 trace 分发 ${JSON.stringify(exhaustive)}`);
      process.exitCode = 1;
    }
  }
}

/** 定位到唯一会话；未找到/歧义时已报错，返回 undefined。 */
async function locate(target: string, outputDir: string): Promise<Located | undefined> {
  const resolved = await resolveTraceTarget(target, outputDir);
  if (resolved === null) {
    writeError(`未找到会话：${target}`);
    process.exitCode = 1;
    return undefined;
  }
  if (resolved.kind === 'ambiguous') {
    writeError(`标题“${target}”对应 ${resolved.candidates.length} 个会话，请改用会话 ID：\n  ${resolved.candidates.join('\n  ')}`);
    process.exitCode = 1;
    return undefined;
  }
  return { sessionId: resolved.sessionId, filePath: resolved.filePath };
}

function listTable(entries: readonly TraceListEntry[]): string {
  const header = ['标题', '会话ID', '对话', '最后活跃'];
  // 标题是列主角（teal），ID/计数/时间是注脚（slate）——表格配色同样守"每列各安其位"。
  const rows = entries.map((entry) => [
    // 子代理会话加 ↳ 前缀：它们是委托派生物，混在列表里不该伪装成用户自己开的会话。
    (entry.parentSession !== undefined ? stdoutStyle.slate('↳ ') : '') + stdoutStyle.teal(entry.title),
    stdoutStyle.slate(entry.sessionId),
    stdoutStyle.slate(`${entry.userMessages} 条`),
    stdoutStyle.slate(formatMinute(entry.modifiedAt)),
  ]);

  const widths = [0, 0, 0, 0];
  for (const row of [header, ...rows]) {
    for (let i = 0; i < 4; i += 1) {
      const value = row[i];
      if (value !== undefined) {
        widths[i] = Math.max(widths[i] ?? 0, displayWidth(value));
      }
    }
  }

  const render = (row: readonly string[]): string =>
    `  ${row.map((cell, i) => padDisplay(cell, widths[i] ?? 0)).join('   ')}`;

  return [render(header), ...rows.map(render)].join('\n');
}

/**
 * 排版记录（导出供 `dsh preview` 目检）：展示 run 与人工注入（meta/compact 不进正文）。
 * 回复正文经 renderMarkdown——与实时对话同一张面孔；TTY 门外它自行透传原始 Markdown，
 * 重定向仍拿到纯文本。"用户"行不渲染：提问里的 #/_ 不是排版意图。块布局：
 * 头部摘要行（时间+轮次+工具数）→ 用户 → 回复:（独行领起，正文整块渲染，
 * 避开启头标签把表格挤歪）→ 用量/错误行。
 */
export function formatRecords(records: readonly TraceRecord[]): string {
  const blocks: string[] = [];
  for (const record of records) {
    if (record.type === 'context') {
      blocks.push(`上下文注入（${record.source}）：${extractText(record.message)}`);
      continue;
    }
    if (record.type !== 'run') {
      continue;
    }
    const lines = [`—— 运行 ${formatMinute(record.startedAt)} · ${record.turns} 轮 · 工具 ${record.toolCallsCount ?? 0} 次 ——`];
    lines.push(`用户: ${extractUserInput(record.messages)}`);
    const reply = extractFinalReply(record.messages);
    lines.push('回复:');
    lines.push(reply !== ''
      ? renderMarkdown(reply)
      : `（${record.finishReason === 'stop' ? '无回复' : '未收敛，无最终回复'}）`);
    const usage = record.usage;
    const hit = cacheHitText(usage);
    const written = cacheWriteText(usage);
    lines.push(usage !== undefined
      ? `用量: 提示 ${usage.promptTokens} / 生成 ${usage.completionTokens} / 共 ${usage.totalTokens} token`
        + (hit !== undefined ? ` / ${hit}` : '')
        + (written !== undefined ? ` / ${written}` : '')
      : '用量: 无');
    if (record.error !== undefined) {lines.push(`错误: ${record.error}`);}
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

/**
 * 上下文体检的终端排版（导出供测试）：指标算法与口径住在 observability/context-review，
 * 这里只负责把标签列对齐，避免在 CLI 里另写一套百分比/短格式。
 */
export function formatContextReview(records: readonly TraceRecord[], options: ReviewOptions = {}): string {
  const rows = contextReviewRows(reviewContext(records, options));
  const width = rows.reduce((max, [label]) => Math.max(max, displayWidth(label)), 0);
  const body = rows.map(([label, value]) => `  ${padDisplay(label, width)}   ${value}`).join('\n');
  return `—— 上下文体检（离线，从 trace 记录计算）——\n${body}`;
}

/**
 * 损坏行的诊断（走 stderr，不进正文）：`dsh trace show > out.md` 的重定向结果应当只是答案，
 * 而"这段历史被跳过了一些行"是诊断信息，两者混在一起会让重定向产物掺进无关内容。
 */
function reportDropped(malformed: number, invalid: number): void {
  const total = malformed + invalid;
  if (total === 0) {return;}
  writeError(`注意：本次读取跳过 ${total} 行（JSON 坏行 ${malformed} · 形状不合 ${invalid}），上述历史可能不完整。`);
}

function extractUserInput(messages: readonly Message[]): string {
  const user = messages.find((m) => m.role === 'user');
  return user !== undefined ? extractText(user).trim() : '';
}

function extractFinalReply(messages: readonly Message[]): string {
  const assistants = messages.filter((m) => m.role === 'assistant');
  const last = assistants[assistants.length - 1];
  return last !== undefined ? extractText(last).trim() : '';
}

function formatMinute(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
