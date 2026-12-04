/**
 * runtime.ts —— 运行时的装配与"一轮任务"的执行记账
 *
 * 从 main.ts 拆出：main 只做解析与派发（进程边界），本模块负责把 config、
 * preset、registry、llm、session、recorder 组装成可运行的 AgentLoop，
 * 并把"压缩 → 执行 → 落 trace → 同步 todo"这条固定序列收在一处。
 */
import { createTurnViewer, type TurnViewer } from '../cli/turn-view.js';
import type { WelcomeInfo } from '../cli/banner.js';
import type { ResolvedConfig } from '../config/loader.js';
import { AgentLoop, compactSession, type AgentRunResult } from '../core/agent-loop/index.js';
import { createLLMProvider, LLMProviderRouter } from '../implementations/llm/index.js';
import { createSystemMessage, Session } from '../implementations/session/index.js';
import { isTodoStore, type TodoItem, type TodoStore } from '../implementations/tools/agent/todo-write-tool.js';
import { loadPreset, mountBuiltinPlugins, ToolRegistry } from '../preset/index.js';
import { lastRunProfile, readTodos, readTraceFile, replayHistory, resolveTracePath, TraceRecorder } from '../trace/index.js';
import type { ContextConfig, LLMProvider, Message, TokenUsage, Tool } from '../types/index.js';
import { mergeUsage } from '../utils/usage.js';

export interface BuiltRuntime {
  readonly agent: AgentLoop;
  readonly session: Session;
  readonly llm: LLMProvider;
  readonly todo?: Tool & TodoStore;
  readonly context?: ContextConfig;
  readonly recorder: TraceRecorder;
  readonly info: WelcomeInfo;
}

export interface BuildRuntimeOptions {
  readonly profile?: string;
  readonly restoreSessionId?: string;
}

export async function buildRuntime(config: ResolvedConfig, options: BuildRuntimeOptions = {}): Promise<BuiltRuntime> {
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

/** 执行一轮任务：压缩 → run/runStream → 落 trace → 同步 todo。viewer 负责 stderr 播报。 */
export async function runAndRecord(
  runtime: BuiltRuntime,
  input: string,
  viewer: TurnViewer,
  onText?: (delta: string) => void,
): Promise<AgentRunResult> {
  // ① 上下文压缩（过程之外）；压缩事件也追加进 trace。
  let compactUsage: TokenUsage | undefined;
  if (runtime.context !== undefined) {
    const compact = await compactSession(runtime.session, runtime.llm, runtime.context);
    compactUsage = compact.usage;
    if (compact.changed && compact.summary !== undefined && compact.keepRecent !== undefined) {
      await runtime.recorder.recordCompaction(runtime.session.id, compact.summary, compact.keepRecent, compact.usage);
      viewer.note(`已压缩为摘要，保留最近 ${compact.keepRecent} 条`);
    } else if (compact.error !== undefined) {
      viewer.note(`压缩失败，本轮跳过（${compact.error.slice(0, 60)}）`);
    }
  }

  const startedAt = Date.now();
  const startSize = runtime.session.size;

  let result: AgentRunResult;
  try {
    result = onText !== undefined
      ? await runtime.agent.runStream(input, onText, undefined, viewer.onEvent)
      : await runtime.agent.run(input, undefined, viewer.onEvent);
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
