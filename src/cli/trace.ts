/**
 * trace.ts —— `dsh trace` 子命令
 *
 * 作用：查阅已落盘的 trace。list 列表格摘要；show 读并排版（跳过 compact 事件）。
 * 只读文件、不碰配置，不需要 API Key。
 */
import { stat } from 'node:fs/promises';
import type { Message } from '../types/index.js';
import type { TraceRecord } from '../trace/recorder.js';
import { listTraces, readTraceFile, resolveTracePath, type TraceListEntry } from '../trace/reader.js';
import { displayWidth, padDisplay } from '../utils/display.js';
import { writeAnswer, writeError } from '../utils/logger.js';

export async function runTraceCommand(
  action: 'list'|'show', target: string|undefined, outputDir: string = 'traces',
): Promise<void> {
  if (action === 'list') {
    const entries = await listTraces(outputDir);
    if (entries.length === 0) {
      writeAnswer('（没有 trace 记录）');
      return;
    }
    writeAnswer(listTable(entries));
    return;
  }
  if (target === undefined) {
    writeError('trace show 需要指定标题、会话 ID 或文件路径');
    process.exitCode = 1;
    return;
  }

  try {
    const path = await resolveShowTarget(target, outputDir);
    const records = await readTraceFile(path);
    writeAnswer(formatRecords(records));
  } catch (error: unknown) {
    writeError(`读取 trace 失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

function listTable(entries: readonly TraceListEntry[]): string {
  const header = ['标题', '会话ID', '对话', '最后活跃'];
  const rows = entries.map((entry) => [
    entry.title,
    entry.sessionId,
    `${entry.userMessages} 条`,
    formatMinute(entry.modifiedAt),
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

async function resolveShowTarget(target: string, outputDir: string): Promise<string> {
  if (target.endsWith('.jsonl')) {
    return resolveTracePath(target, outputDir);
  }
  const byId = resolveTracePath(target, outputDir);
  try {
    await stat(byId);
    return byId;
  } catch {
    const entries = await listTraces(outputDir);
    const hit = entries.find((entry) => entry.title === target);
    return hit !== undefined ? hit.filePath : byId;
  }
}

/** 排版记录：只展示 run 事件（用户输入 + 最终回复），跳过 compact 事件。 */
function formatRecords(records: readonly TraceRecord[]): string {
  const lines: string[] = [];
  for (const record of records) {
    if (record.type !== 'run') {
      continue; // compact 事件不是一次问答，不展示
    }
    lines.push(`运行时间: ${formatMinute(record.startedAt)}`);
    lines.push(`用户: ${extractUserInput(record.messages)}`);
    const reply = extractFinalReply(record.messages);
    lines.push(`回复: ${reply !== '' ? reply : `（${record.finishReason === 'stop' ? '无回复' : '未收敛，无最终回复'}）`}`);

    const usage = record.usage;
    const usageText = usage !== undefined
      ? `提示 ${usage.promptTokens} / 生成 ${usage.completionTokens} / 共 ${usage.totalTokens} token`
      : '无';
    lines.push(`工具调用: ${record.toolCallsCount ?? 0} 次 · 用量: ${usageText}`);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

function extractUserInput(messages: readonly Message[]): string {
  const user = messages.find((m) => m.role === 'user');
  return user !== undefined ? textOf(user) : '';
}

function extractFinalReply(messages: readonly Message[]): string {
  const assistants = messages.filter((m) => m.role === 'assistant');
  const last = assistants[assistants.length - 1];
  return last !== undefined ? textOf(last) : '';
}

function textOf(message: Message): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
    .trim();
}

function formatMinute(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
