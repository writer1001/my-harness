/**
 * answer.ts —— stdout 正文的流式渲染装配（repl 与 preview 共用）
 *
 * 从 repl.ts 抽出：`agent>` 前缀、MarkdownStreamRenderer 切块、未收尾行的
 * ensureBreak 协调——这套拼装是"实时输出效果"的唯一定义处，preview 必须走
 * 同一组件才有目检价值（样式改了 preview 不变 = 假测试）。
 */
import { stopSpinner, stdoutStyle, writeRaw } from '../utils/logger.js';
import { MarkdownStreamRenderer } from '../utils/markdown.js';

export interface AnswerRenderer {
  onText: (delta: string) => void;
  finish: () => void;
  /** 若 stdout 正文行开着未收尾则补换行；供 stderr 播报前协调两流。 */
  ensureBreak: () => void;
}

export function createAnswerRenderer(): AnswerRenderer {
  const stream = new MarkdownStreamRenderer();
  let started = false;
  let open = false; // 正开着 agent 输出行（已写内容但未尾随换行）
  const begin = (): void => {
    if (started) {return;}
    stopSpinner();
    // 发言者标记用主题青（brand 色只给"谁在说话"这类结构锚点，正文永不上色）。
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
