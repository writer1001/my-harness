/**
 * shell-tool.ts —— 面向模型的命令执行工具（能力三元组之「消费者」）
 *
 * 只做三件事：Zod 校验参数、委托给 CommandExecutor、把结果排版成模型可读文本。
 */
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { resolveWithin } from '../path-safety.js';
import type { CommandExecutor, CommandResult } from './executor.js';

export const shellToolParameters = z.object({
  command: z.string().min(1).describe('要执行的 shell 命令'),
  cwd: z.string().optional().describe('工作目录（相对项目根），缺省为项目根'),
  timeout_ms: z.number().int().min(1000).max(300_000).default(30_000).optional().describe('超时（毫秒），默认 30000'),
});

export type ShellToolArgs = z.infer<typeof shellToolParameters>;

export interface ShellToolOptions {
  readonly executor: CommandExecutor;
  readonly defaultCwd?: string;       // 缺省工作目录，默认项目根
  readonly maxOutputChars?: number;
}

export class ShellTool implements Tool {
  readonly name = 'shell';
  readonly description =
    '执行一条 shell 命令，返回退出码、stdout、stderr。用于运行测试、安装依赖、git 操作、查看或修改文件等。' +
    '命令有超时；输出过长会被截断。避免执行破坏性命令（如 rm -rf、git reset --hard）。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(shellToolParameters);

  private readonly executor: CommandExecutor;
  private readonly defaultCwd: string;
  private readonly maxOutputChars: number;

  constructor(options: ShellToolOptions) {
    this.executor = options.executor;
    this.defaultCwd = options.defaultCwd ?? projectRoot();
    this.maxOutputChars = options.maxOutputChars ?? 20_000;
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = shellToolParameters.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };
    }
    const { command, cwd, timeout_ms = 30_000 } = parsed.data;

    // 工作目录必须落在项目根内（与 file 工具同一条规则）。
    const workDir = cwd === undefined || cwd === ''
      ? this.defaultCwd
      : resolveWithin(this.defaultCwd, cwd);
    if (workDir === undefined) {
      return { ok: false, error: `Invalid arguments: "${cwd}" 越出了项目根目录` };
    }

    try {
      const result = await this.executor.execute(command, {
        cwd: workDir,
        timeoutMs: timeout_ms,
      });
      return { ok: true, data: formatResult(result, this.maxOutputChars) };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Shell Error: ${reason}` };
    }
  }
}

function formatResult(result: CommandResult, maxChars: number): string {
  const lines = [
    `exit code: ${result.exitCode}${result.timedOut ? '（超时）' : ''}`,
    `stdout:\n${truncate(result.stdout, maxChars)}`,
  ];
  if (result.stderr !== '') {
    lines.push(`stderr:\n${truncate(result.stderr, maxChars)}`);
  }
  return lines.join('\n');
}

function truncate(text: string, maxChars: number): string {
  const trimmed = text.trimEnd();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return trimmed.slice(0, maxChars) + `\n[已截断，超出 ${trimmed.length - maxChars} 字符]`;
}
