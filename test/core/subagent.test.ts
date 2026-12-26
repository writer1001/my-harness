/**
 * subagent.test.ts —— 子代理委托（task 工具）与三道护栏
 *
 * 单元层用假 spawner 只看工具的判定与回报形状；集成层走真 buildRuntime 递归 + 注入的
 * 脚本 provider（父子按序消耗同一脚本），零网络零凭据。要钉住的是这个特性的全部价值主张
 * 与全部危险面：中间过程不进父窗口、账并进父轮、子会话独立落盘并指回父、深度锁死一层、
 * 预算到点交回部分结论、父取消时配对不破且子的已发生部分照常落盘。
 */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskTool, assertSubagentToolsAllowed, type SubagentOutcome, type SubagentRequest, type SubagentSpawner } from '../../src/implementations/tools/agent/task-tool.js';
import { buildRuntime, runAndRecord } from '../../src/app/runtime.js';
import type { ResolvedConfig } from '../../src/config/loader.js';
import { ScriptedLLMProvider, buildAssistantMessage, buildToolCall } from '../../src/implementations/llm/index.js';
import { createSilentViewer } from '../../src/cli/turn-view.js';
import type { AgentRunResult } from '../../src/core/agent-loop/index.js';
import type { ChatOptions, ChatResponse, LLMProvider, Message, StreamChunk, TokenUsage } from '../../src/types/index.js';

const ctx = { sessionId: 'parent-1' };
const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** 造一个固定结局的 spawner，并把收到的请求留下供断言。 */
function fakeSpawner(
  outcome: Partial<SubagentOutcome> & { sessionId: string },
): { spawner: SubagentSpawner; calls: SubagentRequest[] } {
  const calls: SubagentRequest[] = [];
  const base: SubagentOutcome = {
    sessionId: 'child',
    profile: 'research',
    text: '子结论正文',
    turns: 3,
    toolCallsCount: 5,
    finishReason: 'stop',
    usage: { promptTokens: 900, completionTokens: 120, totalTokens: 1020 },
  };
  return {
    calls,
    spawner: {
      spawn: async (req) => {
        calls.push(req);
        return { ...base, ...outcome };
      },
    },
  };
}

/** 脚本 provider 的带账版本：每次调用可附用量与副作用（用来测取消竞态）。 */
class SteppingProvider implements LLMProvider {
  readonly model = 'step';
  private index = 0;
  readonly calls: number[] = [];
  constructor(private readonly script: ReadonlyArray<{ message: Message; usage?: TokenUsage; before?: () => void }>) {}

  async chat(_history: readonly Message[], _options?: ChatOptions): Promise<ChatResponse> {
    const at = Math.min(this.index, this.script.length - 1);
    this.index += 1;
    this.calls.push(at);
    const step = this.script[at];
    if (step === undefined) {throw new Error('脚本越界');}
    step.before?.();
    const hasCalls = (step.message.toolCalls?.length ?? 0) > 0;
    return {
      message: step.message,
      finishReason: hasCalls ? 'tool_calls' : 'stop',
      ...(step.usage !== undefined ? { usage: step.usage } : {}),
    };
  }

  async *chatStream(): AsyncGenerator<StreamChunk, void, undefined> {
    yield { type: 'end', finishReason: 'stop' };
  }
}

const USE = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };

describe('TaskTool（委托与回报形状）', () => {
  it('声明并发安全：同轮多个委托可并行（账本在 spawn 内同步累加）', () => {
    const tool = new TaskTool({ spawner: fakeSpawner({ sessionId: 'c' }).spawner });
    expect(tool.concurrency).toBe('parallel');
  });

  it('成功委托：结论正文 + 统计行回喂，模型自报的预算透传下去', async () => {
    const { spawner, calls } = fakeSpawner({ sessionId: 'child-abc' });
    const tool = new TaskTool({ spawner });
    const r = await tool.execute({ prompt: '调研 X 站的公开内容并汇总三条要点', max_turns: 6, budget_ms: 30_000 }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('子结论正文');
      expect(r.data).toContain('子会话 child-abc');
      expect(r.data).toContain('3 轮');
      expect(r.data).toContain('↑900 ↓120');
      expect(r.data).not.toContain('部分结论');   // 正常收场不该带中止标注
    }
    const call = calls[0];
    expect(call?.maxTurns).toBe(6);
    expect(call?.parentSessionId).toBe('parent-1');
    expect(call?.signal).toBeDefined();           // 预算与父信号合成的信号必然递下去
  });

  it('未注入 spawner（子运行时/离线装配）：诚实拒绝而不是静默可用', async () => {
    const r = await new TaskTool({}).execute({ prompt: '派个子任务去做点事' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('未启用子任务');}
  });

  it('轮次上限与预算耗尽各自标注，且部分结论仍然回喂（半途结论有用）', async () => {
    const byTurns = new TaskTool({ spawner: fakeSpawner({ sessionId: 'c1', finishReason: 'max_turns', text: '已查到一半' }).spawner });
    const r1 = await byTurns.execute({ prompt: '做个长任务试试看' }, ctx);
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.data).toContain('轮次上限');
      expect(r1.data).toContain('已查到一半');
    }

    const byBudget = new TaskTool({ spawner: fakeSpawner({ sessionId: 'c2', finishReason: 'budget', text: '已读到第三页' }).spawner });
    const r2 = await byBudget.execute({ prompt: '做个会超预算的任务' }, ctx);
    expect(r2.ok).toBe(true);
    if (r2.ok) {expect(r2.data).toContain('工作预算耗尽');}
  });

  it('父信号已断：不算子任务的失败，如实报「随本轮取消」', async () => {
    const ac = new AbortController();
    ac.abort();
    const tool = new TaskTool({ spawner: fakeSpawner({ sessionId: 'c3', finishReason: 'cancelled', text: '半截话' }).spawner });
    const r = await tool.execute({ prompt: '取消场景下的任务' }, { sessionId: 'p', signal: ac.signal });
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('随本轮取消');}
  });

  it('子任务失败或空手而归：一律 ok:false 并指路子会话 trace', async () => {
    const failed = new TaskTool({ spawner: fakeSpawner({ sessionId: 'c4', finishReason: 'error', text: '', error: 'Preset "nope" not found' }).spawner });
    const r1 = await failed.execute({ prompt: '用一个不存在的角色名' }, ctx);
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.error).toContain('Preset "nope" not found');
      expect(r1.error).toContain('traces/c4.jsonl');
    }

    const empty = new TaskTool({ spawner: fakeSpawner({ sessionId: 'c5', text: '   ' }).spawner });
    const r2 = await empty.execute({ prompt: '子任务什么也没写出来' }, ctx);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {expect(r2.error).toContain('没有产出结论');}
  });

  it('参数护栏：驼峰旧键显式拒绝、prompt 过短拒绝、预算越界拒绝', async () => {
    const tool = new TaskTool({ spawner: fakeSpawner({ sessionId: 'c6' }).spawner });
    expect((await tool.execute({ prompt: '一个够长的任务说明', maxTurns: 3 }, ctx)).ok).toBe(false);
    expect((await tool.execute({ prompt: '短' }, ctx)).ok).toBe(false);
    expect((await tool.execute({ prompt: '一个够长的任务说明', max_turns: 99 }, ctx)).ok).toBe(false);
    expect((await tool.execute({ prompt: '一个够长的任务说明', budget_ms: 9_999_999 }, ctx)).ok).toBe(false);
  });

  it('自声明 timeoutMs 高于全局兜底：长任务不该被十分钟误杀', () => {
    expect(new TaskTool({}).timeoutMs).toBeGreaterThan(600_000);
  });
});

describe('子角色权限边界（委托不得提权）', () => {
  it('子集通过：同名与少一项都合法', () => {
    expect(() => assertSubagentToolsAllowed(['task', 'file-read'], ['task', 'file-read', 'shell'])).not.toThrow();
    expect(() => assertSubagentToolsAllowed([], ['task'])).not.toThrow();
  });

  it('越界拒绝：报出多出的工具名，不静默降级', () => {
    expect(() => assertSubagentToolsAllowed(['task', 'shell'], ['task', 'file-read']))
      .toThrow(/shell.*委托不能提权/);
  });
});

// —— 集成：真装配的递归子运行时 ——

async function configFixture(): Promise<{ config: ResolvedConfig; traceDir: string; presetDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'myharness-sub-'));
  created.push(root);
  const traceDir = join(root, 'traces');
  const presetDir = join(root, 'profiles');
  await mkdir(traceDir, { recursive: true });
  await mkdir(presetDir, { recursive: true });
  // 角色同时列出 task：既让父能用，也让"子被摘掉 task"这件事成为可验证的护栏（而不是靠没配）。
  await writeFile(join(presetDir, 'boss.json'), JSON.stringify({
    systemPrompt: '你是主代理，也可以派子代理。',
    tools: ['task', 'todo-write', 'file-read'],
    toolFreshTurns: 1,
  }), 'utf8');
  const config: ResolvedConfig = {
    llmProviders: [{ type: 'openai-chat', baseUrl: 'https://x.test', model: 'm', apiKey: '', supportsVision: false, supportsTools: true, cacheControl: false }],
    defaults: { maxTurns: 8, temperature: 0, topP: 1, maxTokens: 64, toolFreshTurns: 1, toolTimeoutMs: 600_000, maxParallelTools: 8 },
    profile: 'boss', searchKeys: { tavily: 'k' }, searchOrder: ['serper', 'tavily', 'duckduckgo'], traceDir,
    crawlRobots: 'ignore', crawlSession: true, traceAutoTitle: false, pluginDirs: [],
    memoryDir: 'memory', memoryIndexMaxChars: 3000,
    agentsMdEnabled: true, agentsMdMaxChars: 4000,
    webFetchQuota: 0, webSearchQuota: 0,
    bench: { platformLimitMs: 600_000, toolResultReserveMs: 12_000, profile: 'bench', budgetMs: 500_000, toolCapMs: 120_000, maxWebFetchCalls: 6, maxWebSearchCalls: 12, providerIndex: 0, finalizeReserveMs: 30_000, persist: false, persistDir: 'bench-runs' },
    cache: { enabled: true, ttlMs: 60_000, maxEntries: 10, maxBytes: 100_000, dir: join(root, '.cache') },
  };
  return { config, traceDir, presetDir };
}

function flatten(message: Message): string {
  return message.content.map((part) => (part.type === 'text' ? part.text : part.type === 'tool_result' ? part.content : '')).join('');
}

/** 除父会话外唯一的子 trace 文件名。 */
async function onlyChildFile(traceDir: string, parentId: string): Promise<string> {
  const names = (await readdir(traceDir)).filter((n) => n.endsWith('.jsonl') && !n.startsWith(parentId));
  const hit = names[0];
  if (hit === undefined) {throw new Error('未找到子会话文件');}
  return hit;
}

describe('子代理装配（buildRuntime 递归）', () => {
  it('父只拿到结论：中间页全文不进父窗口，窗口长度受限', async () => {
    const { config, traceDir, presetDir } = await configFixture();
    const filler = '很长的页面正文片段。'.repeat(120);   // 子代理的中间产物，绝不该出现在父窗口
    const llm = new ScriptedLLMProvider('t', [
      buildAssistantMessage('', [buildToolCall('task', { prompt: '去读那个站点并把要点整理出来', profile: 'boss' }, 'call-task')]),
      buildAssistantMessage(filler, [buildToolCall('todo-write', { todos: [{ content: '读完了', status: 'done' }] }, 'call-child-tool')]),
      buildAssistantMessage('子结论：共 3 条要点，来源已核对。'),
      buildAssistantMessage('综合回答：依据子代理的三条要点作答。'),
    ]);
    const parent = await buildRuntime(config, { presetDir, llm });
    expect(parent.info.tools).toContain('task');

    const result = await parent.agent.run('帮我调研一下');
    expect(result.finishReason).toBe('stop');

    const history = parent.session.getHistory();
    const toolText = history.map(flatten).join('\n');
    expect(toolText).toContain('子结论：共 3 条要点');
    expect(toolText).toContain('子会话 ');
    expect(toolText).not.toContain('很长的页面正文片段');
    expect(history).toHaveLength(5);   // system + user + assistant + tool + assistant

    // 子的完整轨迹另落自己的文件，父删不连带（独立会话）。
    const childFile = await onlyChildFile(traceDir, parent.session.id);
    const childRaw = await readFile(join(traceDir, childFile), 'utf8');
    expect(childRaw).toContain('很长的页面正文片段');
    const first = JSON.parse((childRaw.split('\n')[0] ?? '{}') as string) as { type: string; origin: string; parent?: string; title: string };
    expect(first).toMatchObject({ type: 'meta', origin: 'sub', parent: parent.session.id });
    expect(first.title).toContain('子任务 ·');
  }, 30_000);

  it('账目并轨：父轮总用量含子代理的调用（与压缩用量同源）', async () => {
    const { config, presetDir } = await configFixture();
    // 四次调用：父①派活、子①干活、子②结论、父②收场；每次 2 tokens。
    const llm = new SteppingProvider([
      { message: buildAssistantMessage('', [buildToolCall('task', { prompt: '把这块内容彻底查清楚并给出结论', profile: 'boss' }, 'call-task')]), usage: USE },
      { message: buildAssistantMessage('', [buildToolCall('todo-write', { todos: [{ content: 'x', status: 'done' }] }, 'ct')]), usage: USE },
      { message: buildAssistantMessage('子的结论。'), usage: USE },
      { message: buildAssistantMessage('父的收场。'), usage: USE },
    ]);
    const parent = await buildRuntime(config, { presetDir, llm });
    const result: AgentRunResult = await runAndRecord(parent, '派活', createSilentViewer());

    // 父循环自己只记两次调用（2×2=4）；并账后应是四次（8）。
    expect(result.usage).toEqual({ promptTokens: 4, completionTokens: 4, totalTokens: 8 });
    // 汇流口已清空：下一轮不该重复计入上一轮的子账。
    expect(await parent.settleSubagents()).toBeUndefined();
  }, 30_000);

  it('深度锁死一层：子装配的工具表没有 task，越界尝试得到「未知工具」回喂且不产生孙会话', async () => {
    const { config, traceDir, presetDir } = await configFixture();
    const llm = new ScriptedLLMProvider('t', [
      buildAssistantMessage('', [buildToolCall('task', { prompt: '尝试再派一个孙任务下去', profile: 'boss' }, 'call-task')]),
      buildAssistantMessage('', [buildToolCall('task', { prompt: '孙任务说明要够长才过校验' }, 'call-grand')]),
      buildAssistantMessage('子的结论：无法再派，已按可用工具作答。'),
      buildAssistantMessage('父收场。'),
    ]);
    const parent = await buildRuntime(config, { presetDir, llm });
    const result = await parent.agent.run('派活');
    expect(result.finishReason).toBe('stop');

    const childFile = await onlyChildFile(traceDir, parent.session.id);
    const childRaw = await readFile(join(traceDir, childFile), 'utf8');
    expect(childRaw).toContain('Unknown tool');       // 子的工具表里确实没有它（可用名单也不含 task）
    expect(childRaw).toContain('Available tools:todo-write, file-read');
    const subFiles = (await readdir(traceDir)).filter(async (name) => {
      const raw = await readFile(join(traceDir, name), 'utf8');
      return raw.includes('"origin":"sub"');
    });
    expect((await Promise.all(subFiles)).filter((n) => n === childFile)).toHaveLength(1);  // 只有这一个子会话
  }, 30_000);

  it('父取消贯穿：本轮以 cancelled 收场、调用配对不破，子的已发生部分照常落盘', async () => {
    const { config, traceDir, presetDir } = await configFixture();
    const ac = new AbortController();
    const llm = new SteppingProvider([
      { message: buildAssistantMessage('', [buildToolCall('task', { prompt: '做个长任务，中途会被取消', profile: 'boss', budget_ms: 60_000 }, 'call-task')]), usage: USE },
      // 子第一轮：交付前先把父信号打断 → 编排层的 race 立即放弃这次工具调用
      { message: buildAssistantMessage('子还在干活', [buildToolCall('todo-write', { todos: [{ content: 'x', status: 'done' }] }, 'ct')]), usage: USE, before: () => {ac.abort();} },
      { message: buildAssistantMessage('子已得的部分结论。'), usage: USE },
      { message: buildAssistantMessage('父不该走到这里。'), usage: USE },
    ]);
    const parent = await buildRuntime(config, { presetDir, llm });
    // 走 runAndRecord 而不是直调 agent.run："取消时仍等子任务收尾"恰恰是记账与落盘的保证点。
    const result = await runAndRecord(parent, '派活', createSilentViewer(), undefined, ac.signal);

    expect(result.finishReason).toBe('cancelled');
    // 父①派活 + 子①干活：两发的额度都要算进本轮（子被取消前已真花了）。
    expect(result.usage).toEqual({ promptTokens: 2, completionTokens: 2, totalTokens: 4 });
    const history = parent.session.getHistory();
    // 取消收尾仍补了 tool 回链：孤儿调用会把后续 continue 的整窗请求打死。
    const callId = history.flatMap((m) => m.toolCalls ?? []).map((c) => c.id);
    const answered = history.filter((m) => m.toolCallId !== undefined).map((m) => m.toolCallId);
    expect(callId).toHaveLength(1);
    expect(answered).toEqual(callId);
    expect(history.map(flatten).join('\n')).toContain('cancelled by the user');

    // 子那边不白跑：已完成的轮次写进了自己的 trace（父轮收尾前等到它落盘）。
    const childRaw = await readFile(join(traceDir, await onlyChildFile(traceDir, parent.session.id)), 'utf8');
    expect(childRaw).toContain('"type":"run"');
    expect(childRaw).toContain('子还在干活');
  }, 30_000);

  it('profile 提权被拒：子角色多出 shell 时无子会话落盘，父轮收到工具错误', async () => {
    const { config, traceDir, presetDir } = await configFixture();
    // 父角色 boss 只有 task/todo-write/file-read；elevated 多出 shell。
    await writeFile(join(presetDir, 'elevated.json'), JSON.stringify({
      systemPrompt: '权限更高的角色。',
      tools: ['task', 'todo-write', 'file-read', 'shell'],
      toolFreshTurns: 1,
    }), 'utf8');
    const llm = new ScriptedLLMProvider('t', [
      buildAssistantMessage('', [buildToolCall('task', { prompt: '委托一件需要提权的事', profile: 'elevated' }, 'call-escalate')]),
      buildAssistantMessage('既然子任务被拒，我自己如实回答。'),
    ]);
    const parent = await buildRuntime(config, { presetDir, llm });
    expect(parent.info.tools).not.toContain('shell');

    const result = await parent.agent.run('派个活');
    expect(result.finishReason).toBe('stop');
    const text = parent.session.getHistory().map(flatten).join('\n');
    expect(text).toContain('shell');
    expect(text).toContain('委托不能提权');
    // 子运行时被拒在跑之前：没有子会话 trace 产生。
    expect((await readdir(traceDir)).filter((n) => n.endsWith('.jsonl'))).toEqual([]);
  }, 30_000);
});
