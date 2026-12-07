/**
 * local-executor.ts —— 本机执行后端
 *
 * 能力三元组里的提供一角：命令在本机直接跑，支持超时强杀，标准输出与错误分列回传。
 * 这里刻意经 shell 执行——模型给的本来就是一条命令行，语义就是 shell 的语义；
 * 与"包装外部二进制时数组直启防注入"是两回事，那种场合没有理由经过 shell。
 */
import { spawn } from 'node:child_process';
import type { CommandExecutor, CommandResult, ExecuteOptions } from './executor.js';

export class LocalCommandExecutor implements CommandExecutor {
  execute(command: string, options: ExecuteOptions): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, { shell: true, cwd: options.cwd });

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL'); // 超时强杀
      }, options.timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
      });
    });
  }
}
