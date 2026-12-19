/**
 * runtime.ts —— 运行时的装配与"一轮任务"的执行记账
 *
 * 从 main.ts 拆出：main 只做解析与派发（进程边界），本模块负责把 config、
 * preset、registry、llm、session、recorder 组装成可运行的 AgentLoop，
 * 并把"压缩 → 执行 → 落 trace → 同步 todo"这条固定序列收在一处。
 */
import { createSilentViewer, createTurnViewer, type TurnViewer } from '../cli/turn-view.js';
import { createHash } from 'node:crypto';
import { aborted } from '../utils/abort.js';
import type { WelcomeInfo } from '../cli/banner.js';
import type { ResolvedConfig } from '../config/loader.js';
import { AgentLoop, compactSession, type AgentRunResult } from '../core/agent-loop/index.js';
import { createLLMProvider, LLMProviderRouter, type LLMProviderConfig } from '../implementations/llm/index.js';
import { createMessage, createSystemMessage, isOriginalSystem, Session } from '../implementations/session/index.js';
import { isTodoStore, type TodoItem, type TodoStore } from '../implementations/tools/agent/todo-write-tool.js';
import { isMemoryStore, type MemoryUsage } from '../implementations/tools/memory/memory-write-tool.js';
import { MemoryStore } from '../implementations/memory/store.js';
import type { SubagentOutcome, SubagentSpawner } from '../implementations/tools/index.js';
import { loadPreset, mountBuiltinPlugins, ToolRegistry, type MountContext } from '../preset/index.js';
import { createPluginServices, loadExternalPlugins } from '../plugin/index.js';
import { lastRunProfile, readTodos, readTraceFile, replayHistory, resolveTracePath, TraceRecorder, type TraceContextRecord, type TracePromptAudit } from '../trace/index.js';
import type { ContextConfig, LLMProvider, Message, MessageContent, TokenUsage, Tool } from '../types/index.js';
import { mergeUsage } from '../utils/usage.js';
import { diag } from '../utils/logger.js';
import { projectRoot } from '../utils/project-root.js';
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
  /** 记忆工具实例（角色引用了才有）：收尾时用它判定本轮是否一行没写。 */
  readonly memory?: Tool & MemoryUsage;
  readonly context?: ContextConfig;
  readonly recorder: TraceRecorder;
  readonly info: WelcomeInfo;
  /** 全新会话（非 continue 恢复）：首轮才落默认名与自动命名。 */
  readonly newSession: boolean;
  /** config trace.autoTitle：首轮成功后 AI 自动改标题（子运行时恒为 false：命名是装饰，不该为它烧一发调用）。 */
  readonly autoTitle: boolean;
  /** 先追加人工文本到 trace，再并入窗口；不触发模型调用，写失败则拒绝注入。 */
  injectContext(text: string, source: TraceContextRecord['source']): Promise<void>;
  /** 子运行时的会话身份声明：首轮据此落一条 origin='sub' 的 meta，而不是 session_N 默认名。 */
  readonly sessionTitle?: { readonly title: string; readonly parent: string };
  /**
   * 等本轮已派出的子任务收场，取走并清空它们的用量（并进父轮账，与压缩用量同源）。
   *
   * 为何要"等"：取消或超时会让循环放弃这次工具调用，但子运行仍在后台跑。不等就记账，
   * 子代理已烧的额度会掉在父轮之外（账少算），它的 trace 也可能没来得及写完。
   * 等待有界：子运行受自身的轮次预算、挂钟预算与取消信号三重约束，不会拖住父轮收尾。
   * 取后即清意味着假定串行跑轮——面板同会话并发已由忙碌集拦截，终端本就串行。
   */
  settleSubagents(): Promise<TokenUsage | undefined>;
}

export interface BuildRuntimeOptions {
  readonly profile?: string;
  readonly restoreSessionId?: string;
  /** 注入现成 provider（面板测试/离线装配）；缺省由 config.llmProviders 建路由。 */
  readonly llm?: LLMProvider;
  /** profiles 目录覆盖（面板测试用）；缺省 loadPreset 内部规则。 */
  readonly presetDir?: string;
  /**
   * 项目根覆盖：记忆目录与插件目录这类锚在仓库根的路径由此注入。
   * 不开放就无法测跨进程闭环（测试会去扫真实仓的 memory/）；生产调用不传，行为不变。
   */
  readonly root?: string;
  /** 轮次上限覆盖（子代理预算闸）：优先级高于角色与全局缺省——护栏由装配施加，不靠角色自觉。 */
  readonly maxTurns?: number;
  /**
   * 单次工具调用的运行级硬顶（评测预算闸）：透传给 AgentLoop，子运行时继承同一个顶——
   * 子代理若不封顶，父轮预算会被一次子任务里的长调用穿透。
   */
  readonly toolTimeoutCapMs?: number;
  readonly remainingWorkMs?: () => number;
  /** 工作期限之前，专留给模型读取结果与收束的时间。 */
  readonly toolResultReserveMs?: number;
  /** 复用父运行时的后端实例（子装配用）：同一批 provider 不应为子任务再 new 一份。 */
  readonly reuseRouters?: UsageRouters;
  /** 子运行时装配标记：有值即代 depth=1——不带 spawner、筛掉 task、会话身份改落 origin='sub'。 */
  readonly subagent?: { readonly parentSessionId: string; readonly title: string };
}

/** 三用途路由组（同一批 provider 实例的三个视图）。 */
export interface UsageRouters {
  readonly task: LLMProvider;
  readonly title: LLMProvider;
  readonly summarize: LLMProvider;
}

export async function buildRuntime(config: ResolvedConfig, options: BuildRuntimeOptions = {}): Promise<BuiltRuntime> {
  const isSub = options.subagent !== undefined;
  const registry = new ToolRegistry<MountContext>();
  const services = createPluginServices(config);

  // 后端先建：子运行时要递同一批实例（而不是再 new 一套连接池/鉴权态），
  // 而 task 工具在装载角色时就需要 spawner，所以路由必须在那之前就绪。
  const routers = options.llm !== undefined
    ? { task: options.llm, title: options.llm, summarize: options.llm }
    : options.reuseRouters ?? createUsageRouters(config.llmProviders, config.routing);
  const llm = routers.task;

  // 子代理用量的汇流口：spawn 往里累加，并把"还在跑的子任务"挂在这里供父轮收尾前等待。
  const subagentUsage: { value: TokenUsage | undefined; pending: Promise<void>[] } = { value: undefined, pending: [] };
  const spawner: SubagentSpawner | undefined = isSub
    ? undefined
    : createSubagentSpawner(config, options, routers, subagentUsage);

  const unmountPlugins = mountBuiltinPlugins(registry);
  // 外部插件后挂：与内置工具重名才能当场检出。装载失败会回滚已注册部分并抛出，
  // 由入口层当成装配失败报给使用者——角色引用不到的工具比直接失败更难查。
  let unmountExternal: () => void = () => {};
  let pluginTools: readonly string[] = [];

  try {
    let restoreHistory: Message[] | undefined = undefined;
    let restoreTodos: readonly TodoItem[] | undefined = undefined;
    let profileName = config.profile;

    if (options.restoreSessionId !== undefined) {
      const records = await readTraceFile(resolveTracePath(options.restoreSessionId, config.traceDir));
      if (records.length === 0) {
        throw new Error(`会话 ${options.restoreSessionId} 无 trace 记录`);
      }
      // 重放整份日志：run/context 追加、compact 替换，得到当前窗口（含摘要、不含 system）。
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

    // 装载外部插件：pluginDirs 为空即完全不装载（那是信任开关，不是性能开关）。必须在角色装载
    // 之前，否则引用了插件工具的角色会在解析时报"未知工具"。后于内置挂载才能检出重名。
    // 新增工具名由登记簿差集算出，供下面的"装了却没引用"诊断用。
    if (config.pluginDirs.length > 0) {
      const beforeNames = new Set(registry.names());
      const loaded = await loadExternalPlugins({
        dirs: config.pluginDirs,
        root: options.root ?? projectRoot(),
        registry,
        services,
      });
      unmountExternal = loaded.dispose;
      pluginTools = loaded.entries.length === 0 ? [] : registry.names().filter((name) => !beforeNames.has(name));
    }

    const preset = await loadPreset(profileName, {
      registry, context: {
        ...config, services, root: options.root ?? projectRoot(),
        ...(spawner !== undefined ? { subagent: spawner } : {}),
      },
      ...(options.presetDir !== undefined ? { presetDir: options.presetDir } : {}),
    });
    // 装了插件而本角色一个都没引用：几乎肯定是角色漏写。不提示的话用户只看到
    // "工具列表里没有它"，转而怀疑插件坏了（preset 文档列出的易错点正是这一条）。
    if (pluginTools.length > 0 && !preset.tools.some((tool) => pluginTools.includes(tool.name))) {
      diag('plugin', `已装载插件工具但角色 ${preset.name} 未引用任何一个（${pluginTools.join(', ')}）：需要在 profiles/${preset.name}.json 的 tools 里加上`);
    }
    // 实例只建一次，三个用途共用同一批对象（连接池/缓存状态跨用途复用）；
    // 分流只是路由器换个子序列。注入 llm 时三用同一个，不分流。

    // 深度护栏的第二道：子角色的工具表里没有 task（即使角色文件列了它）。
    // 与"子装配不注入 spawner"叠加，递归在构造上就无法超过一层。
    const tools = isSub ? preset.tools.filter((tool) => tool.name !== 'task') : preset.tools;

    const todoTool = preset.tools.find(isTodoStore);
    if (todoTool !== undefined && restoreTodos !== undefined) {
      todoTool.restore(restoreTodos);
    }
    const memoryTool = preset.tools.find(isMemoryStore);

    // 记忆索引追加到系统提示**末尾**：服务商的前缀缓存在第一个不相同的字节处失效，
    // 所以把会变的部分放尾部，角色提示与工具声明这些不变的前缀才能稳定命中。
    // 索引只在装配时算一次，会话中途新写的记忆不会反过来扰动已定型的窗口（避免同一会话里
    // 看到两套记忆现状）；子运行时装载同样走这里，所以子代理也拿得到长期记忆。
    const memoryStore = new MemoryStore({ root: options.root ?? projectRoot(), dir: config.memoryDir });
    const memoryIndex = await memoryStore.indexText(config.memoryIndexMaxChars);
    const systemPrompt = memoryIndex.text === ''
      ? preset.systemPrompt
      : `${preset.systemPrompt}\n\n${memoryIndex.text}`;

    const session = restoreHistory !== undefined && options.restoreSessionId !== undefined
      ? new Session({
          id: options.restoreSessionId,
          initialHistory: [createSystemMessage(systemPrompt), ...restoreHistory],
        })
      : beginSession(systemPrompt);

    const agent = new AgentLoop({
      llm, session, tools,
      maxTurns: options.maxTurns ?? preset.maxTurns ?? config.defaults.maxTurns,
      freshTurns: preset.toolFreshTurns ?? config.defaults.toolFreshTurns,
      ...(preset.toolProjection !== undefined ? { toolProjection: preset.toolProjection } : {}),
      toolTimeoutMs: config.defaults.toolTimeoutMs,
      maxParallelTools: config.defaults.maxParallelTools,
      ...(options.remainingWorkMs !== undefined ? { remainingWorkMs: options.remainingWorkMs } : {}),
      ...(options.toolResultReserveMs !== undefined ? { toolResultReserveMs: options.toolResultReserveMs } : {}),
      ...(options.toolTimeoutCapMs !== undefined ? { toolTimeoutCapMs: options.toolTimeoutCapMs } : {}),
      modelDefaults: {
        temperature: preset.temperature ?? config.defaults.temperature,
        topP: preset.topP ?? config.defaults.topP,
        maxTokens: preset.maxTokens ?? config.defaults.maxTokens,
      },
    });

    const recorder = new TraceRecorder({ outputDir: config.traceDir });
    return {
      agent, session, llm,
      titleLlm: routers.title,
      summarizeLlm: routers.summarize,
      ...(todoTool !== undefined ? { todo: todoTool } : {}),
      ...(memoryTool !== undefined ? { memory: memoryTool } : {}),
      ...(preset.context !== undefined ? { context: preset.context } : {}),
      recorder,
      injectContext: async (text, source) => {
        const trimmed = text.trim();
        if (trimmed === '') {throw new Error('上下文不能为空');}
        if (options.restoreSessionId?.endsWith('.jsonl') === true) {throw new Error('注入请用会话 ID，而不是 .jsonl 路径');}
        const message = createMessage({ role: 'user', content: trimmed, metadata: { kind: 'context' } });
        const record: TraceContextRecord = { type: 'context', sessionId: session.id, at: new Date().toISOString(), source, message };
        if (options.restoreSessionId === undefined && session.size === 1) {
          await recordSessionIdentity(recorder, session.id, options.subagent === undefined
            ? undefined : { title: options.subagent.title, parent: options.subagent.parentSessionId });
        }
        await recorder.recordContext(record);
        session.append(message);
      },
      newSession: options.restoreSessionId === undefined,
      autoTitle: !isSub && config.traceAutoTitle,
      ...(isSub && options.subagent !== undefined
        ? { sessionTitle: { title: options.subagent.title, parent: options.subagent.parentSessionId } }
        : {}),
      settleSubagents: async () => {
        // 循环到没有新的在途子任务为止（自用场景下子任务不套娃，一次即可清空）。
        while (subagentUsage.pending.length > 0) {
          const batch = subagentUsage.pending.splice(0);
          await Promise.allSettled(batch);
        }
        const taken = subagentUsage.value;
        subagentUsage.value = undefined;
        return taken;
      },
      info: {
        model: llm.model,
        preset: preset.name,
        tools: tools.map((tool) => tool.name),
      },
    };
  } finally {
    unmountExternal();
    unmountPlugins();
  }
}

/**
 * 子代理委托通路：现场装配一个子运行时、跑完一轮、交回结论与账目。
 *
 * 子会话与父会话完全面向同一批后端与同一套工具护栏（靠 reuseRouters 递实例、
 * 靠 presetDir 共用角色目录），差别只在：窗口从空开始、轮次受预算约束、
 * 不能再派子代理、trace 落在自己文件里并以 origin='sub' 指回父会话。
 * 子运行失败（角色名错、配置缺失）不当成任务失败处理：抛出由工具转成 ok:false 回喂。
 */
function createSubagentSpawner(
  config: ResolvedConfig,
  options: BuildRuntimeOptions,
  routers: UsageRouters,
  ledger: { value: TokenUsage | undefined; pending: Promise<void>[] },
): SubagentSpawner {
  return {
    spawn: async (request) => {
      // 把子任务的完成挂进在途清单：即使父循环因取消/超时放弃了这次调用，
      // 父轮收尾仍会等它落账与落盘（见 BuiltRuntime.settleSubagents 的说明）。
      let settle!: () => void;
      const tracker = new Promise<void>((resolvePromise) => {settle = resolvePromise;});
      ledger.pending.push(tracker);
      try {
        const child = await buildRuntime(config, {
          ...(request.profile !== undefined ? { profile: request.profile } : {}),
          ...(options.presetDir !== undefined ? { presetDir: options.presetDir } : {}),
          ...(options.llm !== undefined ? { llm: options.llm } : { reuseRouters: routers }),
          ...(options.toolTimeoutCapMs !== undefined ? { toolTimeoutCapMs: options.toolTimeoutCapMs } : {}),
          ...(options.root !== undefined ? { root: options.root } : {}),
          ...(options.remainingWorkMs !== undefined ? { remainingWorkMs: options.remainingWorkMs } : {}),
          ...(options.toolResultReserveMs !== undefined ? { toolResultReserveMs: options.toolResultReserveMs } : {}),
          maxTurns: request.maxTurns,
          subagent: {
            parentSessionId: request.parentSessionId,
            title: `子任务 · ${briefTitle(request.prompt)}`,
          },
        });
        const result = await runAndRecord(child, request.prompt, createSilentViewer(), undefined, request.signal);
        const outcome: SubagentOutcome = {
          sessionId: child.session.id,
          profile: child.info.preset,
          text: result.text,
          turns: result.turns,
          toolCallsCount: result.toolCallsCount,
          finishReason: result.finishReason,
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
        };
        ledger.value = mergeUsage(ledger.value, outcome.usage);
        return outcome;
      } finally {
        settle();
      }
    },
  };
}

/** 子会话标题里的任务摘要：首行前 24 字，足以在会话列表里认出派的是什么活。 */
function briefTitle(prompt: string): string {
  const firstLine = prompt.replace(/\s+/g, ' ').trim();
  return firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine;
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

async function recordSessionIdentity(recorder: TraceRecorder, id: string, title: BuiltRuntime['sessionTitle']): Promise<void> {
  if (title !== undefined) {
    await recorder.appendMeta(id, title.title, 'sub', title.parent);
  } else {
    await recorder.appendMeta(id, await recorder.nextDefaultTitle(), 'default');
  }
}

/** 执行一轮任务：压缩 → run/runStream → 落 trace → 同步 todo。viewer 负责 stderr 播报；
 * signal 是运行级取消源（CLI 的 Ctrl+C、面板的请求断开），贯穿模型调用与工具执行。 */
export async function runAndRecord(
  runtime: BuiltRuntime,
  input: string,
  viewer: TurnViewer,
  onText?: (delta: string) => void,
  signal?: AbortSignal,
  userContent: string | MessageContent = input,
): Promise<AgentRunResult> {
  const initial = runtime.session.getHistory();
  const firstRun = initial.slice(1).every((message) => message.role === 'user' && message.metadata?.kind === 'context');
  if (runtime.newSession && firstRun && initial.length <= 1) {
    await recordSessionIdentity(runtime.recorder, runtime.session.id, runtime.sessionTitle);
  }

  // ① 上下文压缩（过程之外）；小调用走 summarize 分流路由；已取消则不再烧摘要调用。
  let compactUsage: TokenUsage | undefined;
  if (runtime.context !== undefined && !aborted(signal)) {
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

  let result: AgentRunResult;
  try {
    result = onText !== undefined
      ? await runtime.agent.runStream(userContent, onText, undefined, viewer.onEvent, signal)
      : await runtime.agent.run(userContent, undefined, viewer.onEvent, signal);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    result = { text: '', turns: 0, finishReason: 'error', error: reason, toolCallsCount: 0 };
  }

  const usage = mergeUsage(mergeUsage(compactUsage, result.usage), await runtime.settleSubagents());
  // 返回体的 usage 与落盘值对齐：压缩小调用与子代理都花了真额度，只进账不进结果
  // 会让呈现层的总结行与 trace 里的数字说法不一（两者都应是"本轮总花费，含旁路"）。
  const settled: AgentRunResult = usage !== undefined && result.usage !== usage
    ? { ...result, usage }
    : result;

  // ② 落盘 run 事件；再同步 todo。
  // prompt 审计：把"模型当时读到的装配提示"钉成指纹（哈希+长度），补上 trace 只记对话的盲区。
  const promptAudit = buildPromptAudit(runtime.session.getHistory(), runtime.agent.tools);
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
    promptAudit,
    messages: runtime.session.getHistory().slice(startSize),
  });

  await runtime.recorder.writeTodos(runtime.session.id, runtime.todo?.getTodos() ?? []);

  // 记忆提示：多轮任务跑完一条都没记，说明有价值的结论正随时丢弃（窗口会被压缩与投影）。
  // 只是一句 stderr 提示，不烧任何调用——自动复盘得额外发一轮模型请求，而多数轮确实无东西可记。
  if (runtime.memory !== undefined && runtime.memory.writtenCount() === 0
    && settled.finishReason === 'stop' && settled.turns >= 4) {
    viewer.note('本轮未写长期记忆：存在跨会话有价值的结论（验证过的方法、已知问题与绕法）时，可用 memory-write 记录一条');
  }

  // 首轮成功且开启 autoTitle：AI 总结标题追加为 meta（覆盖默认名的显示）。
  // 失败静默保默认名（命名是装饰，不是主流程）；prompt 模式进程退出前 await 完成。
  if (runtime.newSession && firstRun && runtime.autoTitle && settled.finishReason !== 'error' && settled.text !== '') {
    const title = await suggestTitle(runtime.titleLlm, input, settled.text);
    if (title !== undefined) {
      await runtime.recorder.appendMeta(runtime.session.id, title, 'auto');
      viewer.note(`会话已自动命名：${title}`);
    }
  }

  return settled;
}

/**
 * 算本轮"装配好的提示"的指纹：系统提示（含记忆索引）与工具表各取字符数 + sha256 前 8 位。
 * 哈希而不是全文：全文会让每条 run 膨胀几 KB，指纹足以回答"两轮读的是不是同一份提示"。
 */
function buildPromptAudit(history: readonly Message[], tools: readonly Tool[]): TracePromptAudit {
  const systemMessage = history.find(isOriginalSystem);
  const systemText = systemMessage === undefined
    ? ''
    : systemMessage.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
  const toolTable = tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
  const toolText = JSON.stringify(toolTable);
  return {
    systemChars: systemText.length,
    systemHash: createHash('sha256').update(systemText).digest('hex').slice(0, 8),
    toolsCount: tools.length,
    toolsChars: toolText.length,
    toolsHash: createHash('sha256').update(toolText).digest('hex').slice(0, 8),
  };
}
