/**
 * interrupt.ts —— Ctrl+C 的运行级语义（仅在有任务在身时装载）
 *
 * 默认 SIGINT 直接杀进程：trace 不落、半成品没人清、面板那边看会话凭空断档。这里把
 * 一次 Ctrl+C 改写成"取消本轮"——signal 贯穿模型调用与工具执行，循环补完调用-结果
 * 配对后以 cancelled 收场，记账照常；再按一次才是真退（兜底对付卡在同步 CPU 的"留痕"
 * 档工具——JS 打断不了正在执行的同步段，只能弃进程）。
 * 空闲期（readline 等输入）不装这个钩子，Ctrl+C 走默认关行语义，与从前一致。
 */
import { stderrStyle, writeLine } from '../utils/logger.js';

export async function withInterrupt<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  let requested = false;
  const onSigint = (): void => {
    if (!requested) {
      requested = true;
      writeLine(stderrStyle.amber('^C 已请求取消本轮（再按一次强制退出）'));
      ac.abort();
      return;
    }
    process.exit(130);
  };
  process.on('SIGINT', onSigint);
  try {
    return await fn(ac.signal);
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}
