/**
 * executor.ts —— 命令执行的「服务定义」（能力三元组之「定义」）
 *
 * 定义「执行一条 shell 命令」的契约与规范化结果。实现方（本地/沙箱）各自提供；
 * 消费者（shell-tool）只依赖接口，不感知后端。
 */

/** 一次命令执行的规范化结果。 */
export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;   // 是否因超时被终止
}

/** 执行选项。 */
export interface ExecuteOptions {
  readonly cwd: string;          // 工作目录
  readonly timeoutMs: number;    // 单次截止
}

/** 命令执行后端契约：只负责「执行 + 收集输出」，排版归 shell-tool。 */
export interface CommandExecutor {
  execute(command: string, options: ExecuteOptions): Promise<CommandResult>;
}
