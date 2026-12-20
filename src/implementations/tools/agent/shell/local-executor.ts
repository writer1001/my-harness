/**
 * local-executor.ts —— 本机执行后端
 *
 * 能力三元组里的提供一角：命令在本机直接跑，支持超时强杀，标准输出与错误分列回传。
 * 这里刻意经 shell 执行——模型给的本来就是一条命令行，语义就是 shell 的语义；
 * 与"包装外部二进制时数组直启防注入"是两回事，那种场合没有理由经过 shell。
 */
import { spawn } from 'node:child_process';
import type { CommandExecutor, CommandResult, ExecuteOptions } from './executor.js';
import { aborted } from '../../../../utils/abort.js';

export class LocalCommandExecutor implements CommandExecutor {
  execute(command: string, options: ExecuteOptions): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, { shell: true, cwd: options.cwd });

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, options.timeoutMs);

      // 运行级取消：强杀与超时同路，但留独立标记供上层区分文案。
      let wasAborted = false;
      const onAbort = (): void => { wasAborted = true; child.kill('SIGKILL'); };
      if (options.signal !== undefined) {
        if (aborted(options.signal)) {onAbort();}
        else {options.signal.addEventListener('abort', onAbort, { once: true });}
      }

      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on('error', (error) => { clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); reject(error); });
      child.on('close', (code) => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        resolve({ exitCode: code ?? 1, stdout, stderr, timedOut, ...(wasAborted ? { aborted: wasAborted } : {}) });
      });
    });
  }
}
