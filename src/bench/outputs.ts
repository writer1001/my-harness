/**
 * outputs.ts —— 产物盘点：运行前后各扫一遍工作目录，交"这一轮动过的文件"
 *
 * 用文件系统事实而不是记账推断：模型可能用 file-write，也可能用 shell 重定向造文件，
 * 只有目录扫描对两条路都成立（manifest 台账不含 shell 产物）。Runner 会真读这些文件，
 * 缺失/不可读/简介空白都会判 output_error——所以清单只收"此刻确实存在且可读"的东西。
 *
 * 排除项是纪律不是品味：traces/ 与 .cache/ 是框架自用状态，manifest 是内部台账，
 * hb-trace.jsonl 是提交物本身——把它们交上去等于把内部目录结构泄给平台，还挤占真产物。
 */
import { open, readdir, stat } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import type { Message, ToolCall } from '../types/index.js';
import { MAX_OUTPUT_FILES, TRACE_FILE_NAME } from './contract.js';
import { redact } from './redact.js';

/** 永不提交的目录段（按名字段命中，任意层级都生效）。 */
const EXCLUDED_DIRS = new Set(['traces', '.cache', 'node_modules', '__pycache__', '.venv', 'venv', '.git']);
/** 明确排除的文件（相对工作目录，斜杠口径）。 */
const EXCLUDED_FILES = new Set(['output/manifest.jsonl', TRACE_FILE_NAME]);
/** 简介取样预算：只读文件头这么多字节——产物可能是视频，不能整读。 */
const PREVIEW_BYTES = 4096;
/** 简介里正文行的最大长度（超出截断）。 */
const SUMMARY_CHARS = 120;

/** 运行前的快照：相对路径 → mtimeMs。 */
export type FileSnapshot = ReadonlyMap<string, number>;

/** 提交项：path 为相对工作目录的路径（保留目录结构），content 为一句非空简介。 */
export interface BenchOutput {
  readonly path: string;
  readonly content: string;
}

/** 递归收集工作目录内普通文件的 mtime；目录不可读即返回空（幂等、不抛）。 */
export async function snapshotFiles(workdir: string): Promise<FileSnapshot> {
  const out = new Map<string, number>();
  await walk(workdir, '', out);
  return out;
}

async function walk(workdir: string, relDir: string, out: Map<string, number>): Promise<void> {
  let entries;
  try {entries = await readdir(join(workdir, relDir), { withFileTypes: true });}
  catch {return;}
  for (const entry of entries) {
    const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) {await walk(workdir, rel, out);}
      continue;
    }
    if (!entry.isFile()) {continue;} // 符号链接与特殊文件不进清单（可读性不可保证）
    const info = await stat(join(workdir, rel)).catch(() => undefined);
    if (info !== undefined) {out.set(rel, info.mtimeMs);}
  }
}

/**
 * 列出新增或改动的文件并配一句非空简介；简介里的凭据同样被替换。
 * 上限 30 是因为 Runner 会真读每个文件；选哪 30 个由题目决定而不是只由新旧决定：
 * 模型先写 answer.txt 再批量产中间文件时，单纯取最新会把被判分的那一个挤出去。
 */
export async function collectOutputs(
  workdir: string, before: FileSnapshot, secrets: readonly string[], promptText = '',
  written?: ReadonlySet<string>,
): Promise<{ outputs: BenchOutput[]; omitted: number }> {
  const after = new Map<string, number>();
  await walk(workdir, '', after);
  const fresh: string[] = [];
  for (const [rel, mtime] of after) {
    if (EXCLUDED_FILES.has(rel) || secrets.some((secret) => rel.includes(secret))) {continue;}
    if (rel.split('/').some((segment) => EXCLUDED_DIRS.has(segment))) {continue;}
    if (written !== undefined && !written.has(rel) && !namedInPrompt(rel, promptText)) {continue;}
    const prev = before.get(rel);
    if (prev === undefined || prev !== mtime) {fresh.push(rel);} // 新文件或本轮改动
  }
  fresh.sort((a, b) => rank(a, promptText) - rank(b, promptText)
    || (after.get(b) ?? 0) - (after.get(a) ?? 0)
    || a.localeCompare(b));
  const outputs: BenchOutput[] = [];
  for (const rel of fresh) {
    if (outputs.length === MAX_OUTPUT_FILES) {break;}
    const content = await summarize(join(workdir, rel), rel, secrets);
    if (content !== undefined) {outputs.push({ path: rel, content });}
  }
  return { outputs, omitted: fresh.length - outputs.length };
}

/** 以成功的工具回执指认产物，不把 shell 草稿或失败写入当成交付。 */
export function writtenPaths(history: readonly Message[]): ReadonlySet<string> {
  const calls = new Map<string, ToolCall>();
  const paths = new Set<string>();
  for (const message of history) {
    for (const call of message.toolCalls ?? []) {calls.set(call.id, call);}
    if (message.role !== 'tool' || message.toolCallId === undefined) {continue;}
    const result = message.content[0];
    const call = calls.get(message.toolCallId);
    if (result?.type !== 'tool_result' || result.isError || (call?.name !== 'file-write' && call?.name !== 'file-edit')) {continue;}
    const filename = call.arguments['filename'];
    if (typeof filename === 'string') {paths.add(normalize(filename));}
  }
  return paths;
}

function namedInPrompt(rel: string, prompt: string): boolean {
  const names = prompt.match(/[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*/gu) ?? [];
  const basename = rel.split('/').at(-1);
  return names.some((name) => {
    const candidate = name.replace(/^\.\//, '').replace(/\.$/, '');
    return candidate === rel || candidate === basename;
  });
}

/** 取舍优先级：题目点名的路径 > 约定产物目录 > 其余（再按新旧）。 */
function rank(rel: string, promptText: string): number {
  if (namedInPrompt(rel, promptText)) {return 0;}
  return rel.startsWith('output/') ? 1 : 2;
}

/**
 * 一句话简介：文本取首个非空行，二进制/空文件给名称与体积。
 * 简介空白是平台违规项，所以每条出口都保证非空；内容里若引用了 key 也在此被过滤。
 */
async function summarize(abs: string, rel: string, secrets: readonly string[]): Promise<string | undefined> {
  const name = rel.split('/').pop() ?? rel;
  let bytes: number;

  let preview = '';
  let isText = false;
  try {
    const handle = await open(abs, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile()) {return undefined;}
      bytes = info.size;
      if (bytes === 0) {return redact(`${name}（空文件）`, secrets);}
      const buf = Buffer.alloc(PREVIEW_BYTES);
      const { bytesRead } = await handle.read(buf, 0, PREVIEW_BYTES, 0);
      preview = buf.subarray(0, bytesRead).toString('utf8');
      // NUL 字节与替换符是二进制的可靠信号（utf8 解码遇非法序列必产 U+FFFD）。
      isText = bytesRead > 0 && !preview.includes('\u0000') && !preview.includes('\uFFFD');
    } finally {await handle.close();}
  } catch {
    return undefined;
  }
  if (!isText) {return redact(`${name}（二进制产物，${bytes} B）`, secrets);}

  const firstLine = redact(preview, secrets).split('\n').map((line) => line.trim()).find((line) => line !== '') ?? '';
  if (firstLine === '') {return redact(`${name}（${bytes} B）`, secrets);}
  const clipped = firstLine.length > SUMMARY_CHARS ? `${firstLine.slice(0, SUMMARY_CHARS)}…` : firstLine;
  return redact(`${name}：${clipped}`, secrets);
}
