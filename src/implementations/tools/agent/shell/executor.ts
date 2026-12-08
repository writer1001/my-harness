/**
 * executor.ts —— 命令执行的接口定义
 *
 * 能力三元组里的定义一角：约定"执行一条命令"的输入、输出与超时行为，规范化结果
 * 不掺厂商或平台细节。具体在哪执行由提供侧决定——今天是本机，将来换沙箱只加一个
 * 实现；消费者依赖本文件，不感知后端。
 */

/** 一次命令执行的规范化结果。 */
export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;   // 是否因超时被终止
  readonly aborted?: boolean;   // 是否因运行级取消被强杀
}

/** 执行选项。 */
export interface ExecuteOptions {
  readonly cwd: string;          // 工作目录
  readonly timeoutMs: number;    // 单次截止
  readonly signal?: AbortSignal; // 运行级取消：强杀子进程，与超时同路但留独立标记
}

/** 命令执行后端的契约：只负责执行与收集输出，排版归 shell-tool。 */
export interface CommandExecutor {
  execute(command: string, options: ExecuteOptions): Promise<CommandResult>;
}
