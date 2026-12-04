/**
 * local-executor.ts —— 本地命令执行后端（能力三元组之「提供」）
 *
 * 用 node:child_process 的 spawn + shell 执行，支持超时终止与流式收集输出。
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
