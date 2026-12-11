import { appendFile, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import type { TokenUsage } from '../types/index.js';
import { TRACE_FILE_NAME } from './contract.js';

export interface RunSummary {
  readonly startedAt: string;
  readonly durationMs: number;
  readonly host: string;
  readonly model: string;
  readonly finishReason: string;
  readonly turns: number;
  readonly toolCalls: number;
  readonly outputCount: number;
  readonly omittedOutputs: number;
  readonly usage?: TokenUsage;
}

/** Index only completed copies. mkdtemp separates concurrent Runner processes. */
export async function mirrorRun(root: string, name: string, trace: string, block: string, summary: RunSummary): Promise<void> {
  if (!/^[\w-][\w.-]*$/.test(name)) {throw new Error('invalid mirror directory name');}
  const base = join(root, name);
  await mkdir(base, { recursive: true, mode: 0o700 });
  const rel = relative(await realpath(root), await realpath(base));
  if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) {
    throw new Error('mirror directory outside project');
  }
  const dir = await mkdtemp(join(base, summary.startedAt.replace(/[:.]/g, '-') + '-'));
  const row = `${JSON.stringify({ id: basename(dir), ...summary })}\n`;
  for (const [file, body] of [[TRACE_FILE_NAME, trace], ['hb-result.txt', block], ['summary.jsonl', row]] as const) {
    await writeFile(join(dir, file), body, { flag: 'wx', mode: 0o600 });
  }
  await appendFile(join(base, 'index.jsonl'), row, { mode: 0o600 });
}
