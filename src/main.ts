#!/usr/bin/env node

import { renderWelcome, type WelcomeInfo } from './cli/banner.js';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { parseArgs } from './cli/parse-args.js';
import { renderHelp } from './cli/help.js';
import { runTraceCommand } from './cli/trace.js';
import { loadConfig, type ResolvedConfig } from './config/loader.js';
import { AgentLoop, compactSession, type AgentRunResult } from './core/agent-loop/index.js';
import { createLLMProvider, LLMProviderRouter } from './implementations/llm/index.js';
import { createSystemMessage, Session } from './implementations/session/index.js';
import { isTodoStore, type TodoItem, type TodoStore } from './implementations/tools/todo-write-tool.js';
import { loadPreset, mountBuiltinPlugins, ToolRegistry } from './preset/index.js';
import { lastRunProfile, readTodos, readTraceFile, replayHistory, resolveTracePath, TraceRecorder } from './trace/index.js';
import type { ContextConfig, LLMProvider, Message, Tool, TokenUsage } from './types/index.js';
import {
  diag, startSpinner, stopSpinner, stdoutStyle, writeAnswer, writeError, writeRaw,
} from './utils/logger.js';
import { addUsage } from './utils/usage.js';
import { MarkdownStreamRenderer, renderMarkdown } from './utils/markdown.js';

interface BuiltRuntime {
  readonly agent: AgentLoop;
  readonly session: Session;
  readonly llm: LLMProvider;
  readonly todo?: Tool & TodoStore;
  readonly context?: ContextConfig;
  readonly recorder: TraceRecorder;
  readonly info: WelcomeInfo;
}

interface BuildRuntimeOptions {
  readonly profile?: string;
  readonly restoreSessionId?: string;
}

async function buildRuntime(config: ResolvedConfig, options: BuildRuntimeOptions = {}): Promise<BuiltRuntime> {
  const registry = new ToolRegistry<ResolvedConfig>();
  const unmountPlugins = mountBuiltinPlugins(registry);

  try {
    let restoreHistory: Message[] | undefined = undefined;
    let restoreTodos: readonly TodoItem[] | undefined = undefined;
    let profileName = config.profile;

    if (options.restoreSessionId !== undefined) {
      const records = await readTraceFile(resolveTracePath(options.restoreSessionId, config.traceDir));
      if (records.length === 0) {
        throw new Error(`会话 ${options.restoreSessionId} 无 trace 记录`);
      }
      // 重放整份日志：run 追加、compact 替换，得到当前窗口（含摘要、不含 system）。
      restoreHistory = replayHistory(records);
      restoreTodos = await readTodos(config.traceDir, options.restoreSessionId);
      if (options.profile === undefined) {
        const recorded = lastRunProfile(records);
        if (recorded !== undefined) {profileName = recorded;}
      }
    }
    if (options.profile !== undefined) {
      profileName = options.profile;
    }

    const preset = await loadPreset(profileName, { registry, context: config });
    const llm = new LLMProviderRouter(config.llmProviders.map((provider) => createLLMProvider(provider)));

    const todoTool = preset.tools.find(isTodoStore);
    if (todoTool !== undefined && restoreTodos !== undefined) {
      todoTool.restore(restoreTodos);
    }

    const session = restoreHistory !== undefined && options.restoreSessionId !== undefined
      ? new Session({
          id: options.restoreSessionId,
          initialHistory: [createSystemMessage(preset.systemPrompt), ...restoreHistory],
        })
      : beginSession(preset.systemPrompt);

    const agent = new AgentLoop({
      llm, session, tools: preset.tools,
      maxTurns: preset.maxTurns ?? config.defaults.maxTurns,
      modelDefaults: {
        temperature: preset.temperature ?? config.defaults.temperature,
        topP: preset.topP ?? config.defaults.topP,
        maxTokens: preset.maxTokens ?? config.defaults.maxTokens,
      },
    });

    return {
      agent, session, llm,
      ...(todoTool !== undefined ? { todo: todoTool } : {}),
      ...(preset.context !== undefined ? { context: preset.context } : {}),
      recorder: new TraceRecorder({ outputDir: config.traceDir }),
      info: {
        model: llm.model,
        preset: preset.name,
        tools: preset.tools.map((tool) => tool.name),
      },
    };
  } finally {
    unmountPlugins();
  }
}

function beginSession(systemPrompt: string): Session {
  const session = new Session();
  session.append(createSystemMessage(systemPrompt));
  return session;
}

function mergeUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (a === undefined) {return b;}
  if (b === undefined) {return a;}
  return addUsage(a, b);
}

async function runAndRecord(
  runtime: BuiltRuntime,
  input: string,
  onText?: (delta: string) => void,
): Promise<AgentRunResult> {
  // ① 上下文压缩（过程之外）；压缩事件也追加进 trace。
  let compactUsage: TokenUsage | undefined;
  if (runtime.context !== undefined) {
    const compact = await compactSession(runtime.session, runtime.llm, runtime.context);
    compactUsage = compact.usage;
    if (compact.changed && compact.summary !== undefined && compact.keepRecent !== undefined) {
      await runtime.recorder.recordCompaction(runtime.session.id, compact.summary, compact.keepRecent, compact.usage);
    }
  }

  const startedAt = Date.now();
  const startSize = runtime.session.size;

  let result: AgentRunResult;
  try {
    result = onText !== undefined
      ? await runtime.agent.runStream(input, onText)
      : await runtime.agent.run(input);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    result = { text: '', turns: 0, finishReason: 'error', error: reason, toolCallsCount: 0 };
  }

  const usage = mergeUsage(compactUsage, result.usage);

  // ② 落盘 run 事件；再同步 todo。
  await runtime.recorder.recordRun({
    type: 'run',
    sessionId: runtime.session.id,
    profileName: runtime.info.preset,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date().toISOString(),
    input,
    turns: result.turns,
    finishReason: result.finishReason,
    toolCallsCount: result.toolCallsCount,
    ...(usage !== undefined ? { usage } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    messages: runtime.session.getHistory().slice(startSize),
  });

  await runtime.recorder.writeTodos(runtime.session.id, runtime.todo?.getTodos() ?? []);

  return result;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));

  if (parsed.type === 'help') {
    renderHelp();
    return;
  }
  if (parsed.type === 'error') {
    writeError(`错误：${parsed.message}`);
    writeError('运行 "dsh --help" 查看用法。');
    process.exitCode = 1;
    return;
  }
  if (parsed.type === 'trace') {
    await runTraceCommand(parsed.action, parsed.target, parsed.outputDir ?? 'traces');
    return;
  }

  let config: ResolvedConfig;
  try {
    config = await loadConfig(parsed.configPath, {
      ...(parsed.type !== 'continue' && parsed.profile !== undefined ? { profile: parsed.profile } : {}),
      ...(parsed.outputDir !== undefined ? { traceDir: parsed.outputDir } : {}),
    });
  } catch (error: unknown) {
    writeError(`配置错误：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  let runtime: BuiltRuntime;
  try {
    runtime = await buildRuntime(config, parsed.type === 'continue'
      ? {
          restoreSessionId: parsed.sessionId,
          ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
        }
      : {});
  } catch (error: unknown) {
    writeError(`装配失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  if (parsed.type === 'prompt') {
    await runPrompt(runtime, parsed.text);
    return;
  }
  await runRepl(runtime);
}

function createAnswerRenderer(): { onText: (delta: string) => void; finish: () => void } {
  const stream = new MarkdownStreamRenderer();
  let started = false;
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
    },
    finish(): void {
      const rest = stream.flush();
      if (rest !== '') {
        begin();
        writeRaw(rest);
      }
      if (started) {
        writeRaw('\n');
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

async function runPrompt(runtime: BuiltRuntime, text: string): Promise<void> {
  const result = await runAndRecord(runtime, text);

  if (result.finishReason === 'error') {
    writeError(`任务失败：${result.error ?? '未知错误'}`);
    process.exitCode = 1;
    return;
  }
  if (result.finishReason === 'max_turns') {
    diag('system', `达到轮次上限（${result.turns} 轮）`);
  }
  writeAnswer(renderMarkdown(result.text));
}

async function runRepl(runtime: BuiltRuntime): Promise<void> {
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
      startSpinner('处理中…');
      const result = await runAndRecord(runtime, input, renderer.onText);
      stopSpinner();

      if (result.finishReason === 'error') {
        renderer.finish();
        writeError(`[error] ${result.error ?? '未知错误'}`);
        continue;
      }

      renderer.finish();
      if (result.finishReason === 'max_turns') {
        diag('system', `达到轮次上限（${result.turns} 轮）`);
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((error: unknown) => {
  writeError(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
