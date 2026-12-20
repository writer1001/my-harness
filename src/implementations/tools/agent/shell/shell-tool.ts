/**
 * shell-tool.ts —— 面向模型的命令执行
 *
 * 能力三元组里的消费一角：校验参数、委托给注入的执行后端、把结果排版成模型好读的
 * 文本，仅此三件事。工作目录限在项目根内；命令内容本身不做过滤——这个工具的定位
 * 是执行能力而不是沙箱，边界靠角色名单把关：某个角色能不能用 shell，由 profile
 * 决定，不由模型决定。
 */
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../../types/index.js';
import { truncateText } from '../../../../utils/truncate.js';
import { zodSchemaToToolParameters } from '../../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../../utils/project-root.js';
import { withinRootDir } from '../../support/path-safety.js';
import { parseToolArgs } from '../../support/tool-args.js';
import { proxyActiveFromEnv, proxyFromEnvSafe } from '../../../../utils/net-error.js';
import type { CommandExecutor, CommandResult } from './executor.js';

/** curl/wget 的连接失败特征（它们在退出码 + stderr 里报，不走异常）。 */
const CURL_CONNECT_FAILURE = /Failed to connect to|couldn't connect|could not connect|Connection refused|Proxy Connection failed|timed out/i;

/** 输出字符数的缺省上限：超出截断并标注，防一条命令的海量输出撑爆窗口。 */
const DEFAULT_MAX_OUTPUT_CHARS = 20_000;

export const shellParameters = z.object({
  command: z.string().min(1).describe('要执行的 shell 命令'),
  cwd: z.string().optional().describe('工作目录（相对项目根，"." 或省略 = 项目根）'),
  timeout_ms: z.number().int().min(1000).max(60_000).default(30_000).optional().describe('超时（毫秒），默认 30000，上限 60000；需要更长请拆分命令'),
});

export type ShellToolArgs = z.infer<typeof shellParameters>;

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
  readonly parameters: JSONSchema = zodSchemaToToolParameters(shellParameters);

  private readonly executor: CommandExecutor;
  private readonly defaultCwd: string;
  private readonly maxOutputChars: number;
  /** Tool 契约截止：参数上限 60s + 强杀与回喂余量；不靠它兜底，进程层自己先杀。 */
  readonly timeoutMs = 90_000;

  constructor(options: ShellToolOptions) {
    this.executor = options.executor;
    this.defaultCwd = options.defaultCwd ?? projectRoot();
    this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(shellParameters, args);
    if (!parsed.ok) {return parsed;}
    const { command, cwd, timeout_ms = 30_000 } = parsed.data;

    // 工作目录必须在项目根内；目录参数允许 "."。
    const loc = withinRootDir(this.defaultCwd, cwd);
    if (!loc.ok) {return loc;}

    try {
      const result = await this.executor.execute(command, {
        cwd: loc.target,
        timeoutMs: timeout_ms,
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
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
    `exit code: ${result.exitCode}${result.timedOut ? '（超时）' : ''}${result.aborted === true ? '（已取消）' : ''}`,
    `stdout:\n${truncateText(result.stdout.trimEnd(), maxChars)}`,
  ];
  if (result.stderr !== '') {
    lines.push(`stderr:\n${truncateText(result.stderr.trimEnd(), maxChars)}`);
  }
  // curl/wget 的代理失败以退出码和 stderr 返回，不经异常路径，故在排版层补提示。
  // 仅在环境已配置代理且输出含连接失败特征时提示。
  if (!result.timedOut && result.aborted !== true && proxyActiveFromEnv()
    && CURL_CONNECT_FAILURE.test(`${result.stderr} ${result.stdout}`)) {
    const label = proxyFromEnvSafe();
    lines.push(`提示：这看起来是出站代理${label === '' ? '' : ` ${label}`}不可达；网络命令可加 --noproxy '*' 直连验证，或确认代理是否在运行。`);
  }
  return lines.join('\n');
}
