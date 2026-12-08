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
import { createLLMProvider, LLMProviderRouter, type LLMProviderConfig } from '../implementations/llm/index.js';
import { createSystemMessage, Session } from '../implementations/session/index.js';
import { isTodoStore, type TodoItem, type TodoStore } from '../implementations/tools/agent/todo-write-tool.js';
import { loadPreset, mountBuiltinPlugins, ToolRegistry } from '../preset/index.js';
import { lastRunProfile, readTodos, readTraceFile, replayHistory, resolveTracePath, TraceRecorder } from '../trace/index.js';
import type { ContextConfig, LLMProvider, Message, TokenUsage, Tool } from '../types/index.js';
import { mergeUsage } from '../utils/usage.js';
import { suggestTitle } from './title.js';

export interface BuiltRuntime {
  readonly agent: AgentLoop;
  readonly session: Session;
  readonly llm: LLMProvider;
  /** 命名小调用专用路由（config.routing.title）；缺省与 llm 同一序列。 */
  readonly titleLlm: LLMProvider;
  /** 压缩摘要小调用专用路由（config.routing.summarize）；缺省同上。 */
  readonly summarizeLlm: LLMProvider;
  readonly todo?: Tool & TodoStore;
  readonly context?: ContextConfig;
  readonly recorder: TraceRecorder;
  readonly info: WelcomeInfo;
  /** 全新会话（非 continue 恢复）：首轮才落默认名与自动命名。 */
  readonly newSession: boolean;
  /** config trace.autoTitle：首轮成功后 AI 自动改标题。 */
  readonly autoTitle: boolean;
}

export interface BuildRuntimeOptions {
  readonly profile?: string;
  readonly restoreSessionId?: string;
  /** 注入现成 provider（面板测试/离线装配）；缺省由 config.llmProviders 建路由。 */
  readonly llm?: LLMProvider;
  /** profiles 目录覆盖（面板测试用）；缺省 loadPreset 内部规则。 */
  readonly presetDir?: string;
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

    const preset = await loadPreset(profileName, {
      registry, context: config,
      ...(options.presetDir !== undefined ? { presetDir: options.presetDir } : {}),
    });
    // 实例只建一次，三个用途共用同一批对象（连接池/缓存状态跨用途复用）；
    // 分流只是路由器换个子序列。注入 llm 时三用同一个，不分流。
    const routers = options.llm !== undefined
      ? { task: options.llm, title: options.llm, summarize: options.llm }
      : createUsageRouters(config.llmProviders, config.routing);
    const llm = routers.task;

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
      freshTurns: preset.toolFreshTurns ?? config.defaults.toolFreshTurns,
      toolTimeoutMs: config.defaults.toolTimeoutMs,
      modelDefaults: {
        temperature: preset.temperature ?? config.defaults.temperature,
        topP: preset.topP ?? config.defaults.topP,
        maxTokens: preset.maxTokens ?? config.defaults.maxTokens,
      },
    });

    return {
      agent, session, llm,
      titleLlm: routers.title,
      summarizeLlm: routers.summarize,
      ...(todoTool !== undefined ? { todo: todoTool } : {}),
      ...(preset.context !== undefined ? { context: preset.context } : {}),
      recorder: new TraceRecorder({ outputDir: config.traceDir }),
      newSession: options.restoreSessionId === undefined,
      autoTitle: config.traceAutoTitle,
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

/**
 * 三用途路由：task 缺省 = 全序列；title/summarize 缺省继承 task 的序列。
 * 实例层只 new 一次，分流后的 Router 引用同一批 provider——同一模型跨用途
 * 不应有两份连接池/鉴权态。
 */
function createUsageRouters(
  configs: readonly LLMProviderConfig[],
  routing?: { readonly task?: readonly number[]; readonly title?: readonly number[]; readonly summarize?: readonly number[] },
): { readonly task: LLMProvider; readonly title: LLMProvider; readonly summarize: LLMProvider } {
  const providers = configs.map((provider) => createLLMProvider(provider));
  const taskSeq = routing?.task ?? providers.map((_, i) => i);
  const at = (seq: readonly number[]): readonly LLMProvider[] => seq.map((i) => providers[i] ?? providers[0]) as readonly LLMProvider[];
  return {
    task: new LLMProviderRouter(at(taskSeq)),
    title: new LLMProviderRouter(at(routing?.title ?? taskSeq)),
    summarize: new LLMProviderRouter(at(routing?.summarize ?? taskSeq)),
  };
}

/** 执行一轮任务：压缩 → run/runStream → 落 trace → 同步 todo。viewer 负责 stderr 播报；
 * signal 是运行级取消源（CLI 的 Ctrl+C、面板的请求断开），贯穿模型调用与工具执行。 */
export async function runAndRecord(
  runtime: BuiltRuntime,
  input: string,
  viewer: TurnViewer,
  onText?: (delta: string) => void,
  signal?: AbortSignal,
): Promise<AgentRunResult> {
  // ① 上下文压缩（过程之外）；小调用走 summarize 分流路由；已取消则不再烧摘要调用。
  let compactUsage: TokenUsage | undefined;
  if (runtime.context !== undefined && signal?.aborted !== true) {
    const compact = await compactSession(runtime.session, runtime.summarizeLlm, runtime.context);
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
  // 首轮回数判定：窗口里除了 system 没别的 = 本会话尚未写过任何 run（continue 恢复天然跳过）。
  const firstRun = startSize <= 1;

  // 新会话首轮：先落默认序列名 session_N（先于 run 事件写入，文件首行即身份）。
  // 定名必须落盘：读取时现算会因删除而集体前移，按名定位会指错对象。
  if (runtime.newSession && firstRun) {
    await runtime.recorder.appendMeta(runtime.session.id, await runtime.recorder.nextDefaultTitle(), 'default');
  }

  let result: AgentRunResult;
  try {
    result = onText !== undefined
      ? await runtime.agent.runStream(input, onText, undefined, viewer.onEvent, signal)
      : await runtime.agent.run(input, undefined, viewer.onEvent, signal);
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
    ...(result.folded !== undefined ? { folded: result.folded } : {}),
    messages: runtime.session.getHistory().slice(startSize),
  });

  await runtime.recorder.writeTodos(runtime.session.id, runtime.todo?.getTodos() ?? []);

  // 首轮成功且开启 autoTitle：AI 总结标题追加为 meta（覆盖默认名的显示）。
  // 失败静默保默认名（命名是装饰，不是主流程）；prompt 模式进程退出前 await 完成。
  if (runtime.newSession && firstRun && runtime.autoTitle && result.finishReason !== 'error' && result.text !== '') {
    const title = await suggestTitle(runtime.titleLlm, input, result.text);
    if (title !== undefined) {
      await runtime.recorder.appendMeta(runtime.session.id, title, 'auto');
      viewer.note(`会话已自动命名：${title}`);
    }
  }

  return result;
}
