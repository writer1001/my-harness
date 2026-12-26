/**
 * runtime.ts —— 运行时的装配与"一轮任务"的执行记账
 *
 * 从 main.ts 拆出：main 只做解析与派发（进程边界），本模块负责把 config、
 * preset、registry、llm、session、recorder 组装成可运行的 AgentLoop，
 * 并把"压缩 → 执行 → 落 trace → 同步 todo"这条固定序列收在一处。
 */
import { createSilentViewer, type TurnViewer } from '../cli/turn-view.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { aborted } from '../utils/abort.js';
import type { WelcomeInfo } from '../cli/banner.js';
import type { ResolvedConfig, ResolvedRouting } from '../config/loader.js';
import { AgentLoop, compactSession, type AgentRunResult } from '../core/agent-loop/index.js';
import { createLLMProvider, LLMProviderRouter, type LLMProviderConfig } from '../implementations/llm/index.js';
import { createMessage, createSystemMessage, isOriginalSystem, Session } from '../implementations/session/index.js';
import { isTodoStore, type TodoItem, type TodoStore } from '../implementations/tools/agent/todo-write-tool.js';
import { assertSubagentToolsAllowed } from '../implementations/tools/agent/task-tool.js';
import { isMemoryStore, type MemoryUsage } from '../implementations/tools/memory/memory-write-tool.js';
import { MemoryStore } from '../implementations/memory/store.js';
import { extractAgentsMdSections } from '../implementations/agents-md/store.js';
import type { SubagentOutcome, SubagentSpawner } from '../implementations/tools/index.js';
import { loadPreset, mountBuiltinPlugins, ToolRegistry, type MountContext } from '../preset/index.js';
import { createPluginServices, loadExternalPlugins } from '../plugin/index.js';
import { lastRunProfile, readTodos, readTraceFile, replayHistory, resolveTracePath, TraceRecorder, type TraceContextRecord, type TracePromptAudit } from '../trace/index.js';
import type { ContextConfig, LLMProvider, Message, MessageContent, TokenUsage, Tool } from '../types/index.js';
import { mergeUsage } from '../utils/usage.js';
import { diag } from '../utils/logger.js';
import { projectRoot } from '../utils/project-root.js';
import { suggestTitle } from './title.js';

/** 子运行时的会话身份：标题与父会话 id。 */
export interface SubagentIdentity {
  readonly parentSessionId: string;
  readonly title: string;
}

/** 会话标题记录：展示名与所属父会话。 */
export interface SessionTitle {
  readonly title: string;
  readonly parent: string;
}

/** 子代理用量汇流口：累加已完成的子任务用量，并挂住在跑子任务供父轮收尾前等待。 */
export interface SubagentLedger {
  value: TokenUsage | undefined;
  pending: Promise<void>[];
}

/** 三用途路由组（同一批 provider 实例的三个视图）。 */
export interface UsageRouters {
  readonly task: LLMProvider;
  readonly title: LLMProvider;
  readonly summarize: LLMProvider;
}

export interface BuildRuntimeOptions {
  readonly profile?: string;
  readonly restoreSessionId?: string;
  /** 使用统一后端。*/
  readonly llm?: LLMProvider;
  readonly presetDir?: string;
  readonly root?: string;
  readonly maxTurns?: number;
  readonly toolTimeoutCapMs?: number;
  readonly remainingWorkMs?: () => number;
  readonly toolResultReserveMs?: number;
  /** 非收束模型请求的最小寿命（毫秒）：不足时提前收束而不掐断；缺省 0 表示不额外限制。 */
  readonly minModelCutoffMs?: number;
  /** 复用父运行时的后端实例（子装配用）。*/
  readonly reuseRouters?: UsageRouters;
  /** 子运行时装配标记。 */
  readonly subagent?: SubagentIdentity;
}

export interface BuiltRuntime {
  readonly session: Session;
  readonly llm: LLMProvider;
  readonly titleLlm: LLMProvider;
  readonly summarizeLlm: LLMProvider;

  readonly agent: AgentLoop;
  readonly todo?: Tool & TodoStore;
  /** 记忆工具实例：收尾时用它判定本轮是否一行没写。 */
  readonly memory?: Tool & MemoryUsage;
  readonly context?: ContextConfig;
  readonly recorder: TraceRecorder;
  readonly info: WelcomeInfo;
  /** 是不是全新会话。 */
  readonly newSession: boolean;
  /** config trace.autoTitle：首轮成功后 AI 自动改标题。 */
  readonly autoTitle: boolean;
  /** 先追加人工文本到 trace，再并入窗口；不触发模型调用，写失败则拒绝注入。 */
  injectContext(text: string, source: TraceContextRecord['source']): Promise<void>;
  /** 子运行时的会话身份声明：首轮据此落一条 origin='sub' 的 meta，而不是 session_N 默认名。 */
  readonly sessionTitle?: SessionTitle;
  /** 等本轮已派出的子任务收场，取走并清空它们的用量。*/
  settleSubagents(): Promise<TokenUsage | undefined>;
}

export async function buildRuntime(config: ResolvedConfig, options: BuildRuntimeOptions = {}): Promise<BuiltRuntime> {
  const isSub = options.subagent !== undefined;
  const registry = new ToolRegistry<MountContext>();
  const services = createPluginServices(config);

  // 后端先建：子运行时要递同一批实例， 而 task 工具在装载角色时就需要 spawner。
  // 优先取 BuildRuntimeOptions，后才 Config。
  const routers = options.llm !== undefined
    ? { task: options.llm, title: options.llm, summarize: options.llm }
    : options.reuseRouters ?? createUsageRouters(config.llmProviders, config.routing);
  const llm = routers.task;

  // 子代理用量的汇流口：spawn 往里累加，并把"还在跑的子任务"挂在这里供父轮收尾前等待。
  const subagentUsage: SubagentLedger = { value: undefined, pending: [] };
  //  spawner 须更早创建，但父角色工具名在 preset 装载后才知道，使用延迟填值。
  const parentToolNames: { value: readonly string[] } = { value: [] };
  const spawner: SubagentSpawner | undefined = isSub
    ? undefined
    : createSubagentSpawner(config, options, routers, subagentUsage, parentToolNames);

  const unmountPlugins = mountBuiltinPlugins(registry);
  // 卸载器声明在 try 之外：finally 块必须能调用它（内置挂载的回滚是无条件的）。
  let unmountExternal: () => void = () => {};

  try {
    let restoreHistory: Message[] | undefined = undefined;
    let restoreTodos: readonly TodoItem[] | undefined = undefined;
    let profileName = config.profile;
    // 续跑会话上一次运行所载的角色；全新会话或尚无 run 记录时不存在。
    // 它同时是切换判定的锚点（见下方 profile-change 落盘处）：不显式覆盖时本轮会用到的角色。
    let recordedProfile: string | undefined = undefined;

    if (options.restoreSessionId !== undefined) {
      const records = await readTraceFile(resolveTracePath(options.restoreSessionId, config.traceDir));
      if (records.length === 0) {
        throw new Error(`会话 ${options.restoreSessionId} 无 trace 记录`);
      }
      // 重放整份日志：run/context 追加、compact 替换，得到当前窗口（含摘要、不含 system）。
      restoreHistory = replayHistory(records);
      restoreTodos = await readTodos(config.traceDir, options.restoreSessionId);
      recordedProfile = lastRunProfile(records);
      if (options.profile === undefined && recordedProfile !== undefined) {
        profileName = recordedProfile;
      }
    }
    if (options.profile !== undefined) {
      profileName = options.profile;
    }

    // 外部插件后挂：能检出与内置工具的重名。装载失败会回滚已注册部分并抛出装配失败报给使用者。
    let pluginTools: readonly string[] = [];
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
    // 父角色的授权边界在此定型：子运行时解析出自己的工具表后按此核对，profile 参数不得提权。
    parentToolNames.value = tools.map((tool) => tool.name);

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

    // AGENTS.md 通用工程德性注入：放在记忆索引**之前**——AGENTS.md 变更频率低于记忆，
    // 放前面让更稳定的前缀先命中缓存。只取"怎么写代码与文档"相关节，不取仓库开发专属内容。
    const agentsMdBlock = config.agentsMdEnabled
      ? await loadAgentsMdBlock(options.root ?? projectRoot(), config.agentsMdMaxChars)
      : '';

    const systemPrompt = [preset.systemPrompt, agentsMdBlock, memoryIndex.text]
      .filter((part) => part !== '')
      .join('\n\n');

    const session = restoreHistory !== undefined && options.restoreSessionId !== undefined
      ? new Session({
          id: options.restoreSessionId,
          initialHistory: [createSystemMessage(systemPrompt), ...restoreHistory],
        })
      : beginSession(systemPrompt);

    // 角色切换是"动作"不是"结果"：run 事件只记本轮用了什么角色（结果事实），
    // 显式覆盖另落一条 profile-change meta，审计才能区分"默认沿用"与"用户主动换角色"。
    // 锚点是"不显式覆盖时本轮会用到的角色"：续跑沿用上次所载，新会话取配置缺省；
    // 显式值与锚点相同只是确认沿用，不算切换。子运行时的切换记录由 spawner 在
    // 权限校验通过后写入（早于校验就会让被拒的提权尝试也留下子 trace 文件），普通运行时在 session 建立后落盘。
    const roleAnchor = recordedProfile ?? config.profile;
    if (!isSub && options.profile !== undefined && options.profile !== roleAnchor) {
      await new TraceRecorder({ outputDir: config.traceDir }).appendProfileChange(session.id, options.profile);
    }

    const agent = new AgentLoop({
      llm, session, tools,
      maxTurns: options.maxTurns ?? preset.maxTurns ?? config.defaults.maxTurns,
      freshTurns: preset.toolFreshTurns ?? config.defaults.toolFreshTurns,
      ...(preset.toolProjection !== undefined ? { toolProjection: preset.toolProjection } : {}),
      toolTimeoutMs: config.defaults.toolTimeoutMs,
      maxParallelTools: config.defaults.maxParallelTools,
      ...(options.remainingWorkMs !== undefined ? { remainingWorkMs: options.remainingWorkMs } : {}),
      toolResultReserveMs: options.toolResultReserveMs ?? 0,
      ...(options.minModelCutoffMs !== undefined ? { minModelCutoffMs: options.minModelCutoffMs } : {}),
      toolTimeoutCapMs: options.toolTimeoutCapMs ?? 0,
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
  ledger: SubagentLedger,
  parentToolNames: { value: readonly string[] },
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
        // 权限校验必须在跑子任务之前：子角色工具集是父角色的子集才允许继续。
        // profile 由模型自报，装配层据此换了角色文件——不校验就等于把角色裁剪变成可绕过的建议。
        assertSubagentToolsAllowed(child.info.tools, parentToolNames.value);
        // 权限校验通过后才落角色切换记录：被拒的提权尝试不产生 profile-change meta。
        if (request.profile !== undefined && request.profile !== config.profile) {
          await new TraceRecorder({ outputDir: config.traceDir }).appendProfileChange(child.session.id, request.profile);
        }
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
  routing?: ResolvedRouting,
): UsageRouters {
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
    await recorder.appendTitle(id, title.title, 'sub', title.parent);
  } else {
    await recorder.appendTitle(id, await recorder.nextDefaultTitle(), 'default');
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
    if (compact.changed && compact.summary !== undefined && compact.startMessageId !== undefined && compact.summaryMessageId !== undefined) {
      await runtime.recorder.recordCompaction(runtime.session.id, compact.summary, compact.startMessageId, compact.summaryMessageId, compact.usage);
      viewer.note(`已压缩为摘要，保留最近 ${compact.keepRecent ?? 0} 条`);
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
      await runtime.recorder.appendTitle(runtime.session.id, title, 'auto');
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

/** AGENTS.md 注入块的前导说明：告诉模型这是什么、从哪来。 */
const AGENTS_MD_PREAMBLE = '本仓的工程约定（摘自 AGENTS.md，只取与"怎么写代码与文档"相关的部分）：';

/**
 * 读项目根的 AGENTS.md，提取通用工程德性节，按字符预算拼装成注入块。
 * 文件不存在或读失败时返回空串（注入是增益，不该因缺文件而拒绝装配）。
 * 超预算时按节丢弃并告知还剩几节——不硬切句子，半句约定比没有约定更误导。
 */
async function loadAgentsMdBlock(root: string, maxChars: number): Promise<string> {
  let raw: string;
  try {
    raw = await readFile(join(root, 'AGENTS.md'), 'utf8');
  } catch {
    return '';
  }
  const sections = extractAgentsMdSections(raw);
  if (sections.length === 0) {return '';}

  const parts: string[] = [AGENTS_MD_PREAMBLE];
  let used = AGENTS_MD_PREAMBLE.length;
  let omitted = 0;
  for (const section of sections) {
    const block = `### ${section.title}\n\n${section.body}`;
    if (used + block.length > maxChars) {omitted += 1; continue;}
    parts.push(block);
    used += block.length;
  }
  if (omitted > 0) {
    parts.push(`（另有 ${omitted} 节因长度预算未列出）`);
  }
  return parts.join('\n\n');
}
