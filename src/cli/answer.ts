/**
 * answer.ts —— stdout 正文的流式渲染装配（repl 与 preview 共用）
 *
 * MarkdownStreamRenderer 切块、ensureBreak 协调未收尾行的状态。
 */
import { stopSpinner, stdoutStyle, writeRaw } from '../utils/logger.js';
import { MarkdownStreamRenderer } from '../utils/markdown.js';

/** 定义一套可共用、复用的 stdout 正文的流式渲染装配函数组。*/
export interface AnswerRenderer {
  onText: (delta: string) => void;
  finish: () => void;
  /** 若 stdout 正文行开着未收尾则补换行；供 stderr 播报前协调两流。 */
  ensureBreak: () => void;
}

/** 系统自用的一套统一、可共用、复用的 stdout 正文的流式渲染装配函数组。*/
export function createAnswerRenderer(): AnswerRenderer {
  // 一些全局状态。
  const stream = new MarkdownStreamRenderer();
  let started = false;
  let open = false;       // agent 已写内容但未尾随换行
  const begin = (): void => {
    if (started) {return;}// 幂等
    stopSpinner();
    // 发言者标记用主题青。
    writeRaw(`${stdoutStyle.bold(stdoutStyle.teal('agent >'))} `);
    started = true;
  };

  return {
    onText(delta: string): void {
      const output = stream.push(delta);
      if (output === '') {return;}
      begin();
      writeRaw(output);
      open = true;
    },
    ensureBreak(): void {
      if (!open) {return;}
      writeRaw('\n');
      open = false;
    },
    finish(): void {
      const rest = stream.flush();
      if (rest !== '') {
        begin();
        writeRaw(rest);
        open = true;
      }
      if (open) {
        writeRaw('\n');
        open = false;
      }
    },
  };
}
