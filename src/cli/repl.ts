/**
 * repl.ts —— 两种运行形态的交互外壳（一次性任务 / 会话循环）
 *
 * 从 main.ts 拆出：main 只做"解析→配置→装配→派发"，本模块负责派发后的
 * 呈现编排——正文走 stdout（流式 Markdown 渲染），过程播报走 stderr
 * （turn-view），两流交织由 ensureBreak 协调。输出纪律仍归 logger 单口。
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { renderWelcome } from './banner.js';
import { createTurnViewer } from './turn-view.js';
import { runAndRecord, type BuiltRuntime } from '../app/runtime.js';
import { startSpinner, stopSpinner, stdoutStyle, writeAnswer, writeRaw } from '../utils/logger.js';
import { MarkdownStreamRenderer, renderMarkdown } from '../utils/markdown.js';

/** 一次性任务（`dsh prompt "…"`）：非流式，跑完一次性渲染答案；失败置退出码。 */
export async function runPrompt(runtime: BuiltRuntime, text: string): Promise<void> {
  const viewer = createTurnViewer();
  const start = Date.now();
  const result = await runAndRecord(runtime, text, viewer);
  viewer.finish(result, Date.now() - start);

  if (result.finishReason === 'error') {
    // 失败详情已由 viewer 总结行（stderr）播报；这里只定退出码。
    process.exitCode = 1;
    return;
  }
  writeAnswer(renderMarkdown(result.text));
}

/** 交互循环（`dsh`）：逐 token 流式渲染，/help /exit 为会话内命令。 */
export async function runRepl(runtime: BuiltRuntime): Promise<void> {
  renderWelcome(runtime.info);
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    for (;;) {
      let input: string;
      try {
        input = (await rl.question('you >')).trim();
      } catch {
        break;
      }

      if (input === '/exit' || input === '/quit') {
        writeAnswer('再见。');
        return;
      }
      if (input === '/help') {
        renderSessionHelp();
        continue;
      }
      if (input === '') {
        continue;
      }

      const renderer = createAnswerRenderer();
      const viewer = createTurnViewer(renderer.ensureBreak);
      const turnStart = Date.now();
      startSpinner('处理中…');
      const result = await runAndRecord(runtime, input, viewer, renderer.onText);
      stopSpinner();

      renderer.finish();
      // 总结行晚于正文收尾，避免被顶进答案末行；错误/上限详情即此行，不另写 stderr。
      viewer.finish(result, Date.now() - turnStart);
      if (result.finishReason === 'error') {
        continue;
      }
    }
  } finally {
    rl.close();
  }
}

function createAnswerRenderer(): {
  onText: (delta: string) => void;
  finish: () => void;
  /** 若 stdout 正文行开着未收尾则补换行；供 stderr 播报前协调两流。 */
  ensureBreak: () => void;
} {
  const stream = new MarkdownStreamRenderer();
  let started = false;
  let open = false; // 正开着 agent 输出行（已写内容但未尾随换行）
  const begin = (): void => {
    if (started) {return;}
    stopSpinner();
    writeRaw(`${stdoutStyle.bold(stdoutStyle.green('agent>'))} `);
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

function renderSessionHelp(): void {
  writeAnswer(stdoutStyle.bold('会话命令'));
  writeAnswer(`  ${stdoutStyle.bold('/help')}  显示本帮助`);
  writeAnswer(`  ${stdoutStyle.bold('/exit')}  退出（等价 /quit）`);
  writeAnswer('  直接输入任务内容即可开始对话');
}
