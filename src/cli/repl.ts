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
import { createAnswerRenderer } from './answer.js';
import { withInterrupt } from './interrupt.js';
import { createTurnViewer } from './turn-view.js';
import { runAndRecord, type BuiltRuntime } from '../app/runtime.js';
import { startSpinner, stopSpinner, stdoutStyle, writeAnswer, writeError } from '../utils/logger.js';
import { renderMarkdown } from '../utils/markdown.js';

/** 一次性任务（`dsh prompt "…"`）：非流式，跑完一次性渲染答案；失败置退出码。 */
export async function runPrompt(runtime: BuiltRuntime, text: string): Promise<void> {
  const viewer = createTurnViewer();
  const start = Date.now();
  const result = await withInterrupt((signal) => runAndRecord(runtime, text, viewer, undefined, signal));
  viewer.finish(result, Date.now() - start);

  if (result.finishReason === 'error') {
    // 失败详情已由 viewer 总结行（stderr）播报；这里只定退出码。
    process.exitCode = 1;
    return;
  }
  if (result.finishReason === 'cancelled') {
    // 取消收场：历史已补配对并落账，无正文可渲染，退出码区别于失败。
    process.exitCode = 130;
    return;
  }
  if (result.finishReason === 'budget') {
    // 工作预算耗尽：与用户取消同属"没跑完"，但不是用户按的中断，退出码 131 区分开。
    process.exitCode = 131;
    return;
  }
  if (result.finishReason === 'finalized_failed') {
    // 收束失败（预算到点且收束调用未取回）：同属"没跑完"，退出码 132 与预算耗尽区分开。
    process.exitCode = 132;
    return;
  }
  writeAnswer(renderMarkdown(result.text));
}

/** 交互循环（`dsh`）：逐 token 流式渲染，/help /inject /exit 为会话内命令。 */
export async function runRepl(runtime: BuiltRuntime): Promise<void> {
  renderWelcome(runtime.info);
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    for (;;) {
      let input: string;
      try {
        input = (await rl.question(`${stdoutStyle.bold(stdoutStyle.sky('you > '))}`)).trim();
      } catch {break;}

      if (input === '/exit' || input === '/quit') {
        writeAnswer('再见 (￣▽￣)~☆ ');
        return;
      }
      if (input === '/help') {
        renderSessionHelp();
        continue;
      }
      if (/^\/inject(?:\s|$)/u.test(input)) {
        const text = input.slice('/inject'.length).trim();
        if (text === '') {
          writeAnswer('用法：/inject <上下文文本>');
          continue;
        }
        try {
          await runtime.injectContext(text, 'repl-inject');
          writeAnswer('上下文已保存，下一轮会带上它。');
        } catch (error: unknown) {
          writeError(`注入失败：${error instanceof Error ? error.message : String(error)}`);
        }
        continue;
      }
      if (input === '') {
        continue;
      }

      const renderer = createAnswerRenderer();
      const viewer = createTurnViewer(renderer.ensureBreak);
      const turnStart = Date.now();
      startSpinner('处理中 …');
      const result = await withInterrupt((signal) => runAndRecord(runtime, input, viewer, renderer.onText, signal));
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

function renderSessionHelp(): void {
  writeAnswer(stdoutStyle.bold('会话命令'));
  writeAnswer(`  ${stdoutStyle.bold('/help')}  显示本帮助`);
  writeAnswer(`  ${stdoutStyle.bold('/inject <文本>')}  保存补充上下文，不立即调用模型`);
  writeAnswer(`  ${stdoutStyle.bold('/exit')}  退出（等价 /quit）`);
  writeAnswer('  直接输入任务内容即可开始对话；Ctrl+C 取消当前轮，可再次输入续跑');
}
