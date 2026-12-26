/**
 * tool-limits.test.ts —— 单次调用挂钟截止 / 运行级取消 / 凭据拉黑 / 复用前缀契约
 *
 * 全部零网络零真进程：工具用注入桩，循环用 Scripted/Recording provider。
 * 取消与超时的关键纪律都在这里钉：调用-结果配对不破、文案确定性（continue 重放
 * 字节一致）、超时不终止循环而取消终止。
 */
import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../../src/core/agent-loop/index.js';
import { Session } from '../../src/implementations/session/index.js';
import { createMessage } from '../../src/implementations/session/index.js';
import { buildAssistantMessage, buildToolCall, ScriptedLLMProvider } from '../../src/implementations/llm/index.js';
import { FileReadTool } from '../../src/implementations/tools/fs/file-read-tool.js';
import { InputReadTool } from '../../src/implementations/tools/fs/input-read-tool.js';
import { DocumentReadTool } from '../../src/implementations/tools/fs/document-read-tool.js';
import { ListDirTool } from '../../src/implementations/tools/fs/list-dir-tool.js';
import { SearchFileTool } from '../../src/implementations/tools/fs/search-file-tool.js';
import { REUSE_NOTICE_PREFIX } from '../../src/implementations/tools/download/file-download-tool.js';
import { secretReadNote } from '../../src/implementations/tools/support/secret-path.js';
import type { ChatOptions, ChatResponse, JSONSchema, LLMProvider, Message, StreamChunk, Tool, ToolContext, ToolResult } from '../../src/types/index.js';

const ctx = { sessionId: 't' };
const noopSchema: JSONSchema = { type: 'object', properties: {} };

/** 永不返回的桩：可选地响应 signal（测"配合档"），不响应则测 race 兜底。 */
function blocker(name: string, cooperative: boolean): Tool {
  return {
    name,
    description: 'test',
    parameters: noopSchema,
    async execute(_args: unknown, context: ToolContext): Promise<ToolResult> {
      if (!cooperative) {return new Promise<ToolResult>(() => {});}
      return new Promise<ToolResult>((_resolve, reject) => {
        context.signal?.addEventListener('abort', () => {reject(context.signal?.reason ?? new Error('aborted'));}, { once: true });
      });
    },
  };
}

/** 带 usage 的回复脚本：验证取消轮的用量并入。 */
const scriptedWithUsage = (turns: Array<{ reply: Message; usage?: { promptTokens: number; completionTokens: number; totalTokens: number } }>) =>
  new ScriptedLLMProvider('t', turns.map((t) => t.reply));

/** 带 usage 的一次性 provider：验证"取消轮的已发生用量并入本轮"。 */
class UsageProvider implements LLMProvider {
  readonly model = 'u';
  private i = 0;
  constructor(private readonly replies: readonly ChatResponse[]) {}
  async chat(_history: readonly Message[], _options?: ChatOptions): Promise<ChatResponse> {
    const r = this.replies[Math.min(this.i, this.replies.length - 1)] as ChatResponse;
    this.i += 1;
    return r;
  }
  async *chatStream(): AsyncGenerator<StreamChunk, void, undefined> {yield { type: 'end' };}
}
describe('挂钟截止（单次工具调用）', () => {
  it('不配合的工具被 race 放弃：回喂超时错误、循环继续跑完（stop 收场）', async () => {
    const session = new Session();
    session.append(createMessage({ role: 'system', content: 's' }));
    const llm = scriptedWithUsage([
      { reply: buildAssistantMessage('', [buildToolCall('hang', {}, 'c1')]) },
      { reply: buildAssistantMessage('换个办法完成了') },
    ]);
    const loop = new AgentLoop({ freshTurns: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
      llm, session, tools: [blocker('hang', false)], maxTurns: 4,
      toolTimeoutMs: 60,   // 极小值：测试里 60ms 即"挂死"
    });
    const result = await loop.run('做个会卡住的事');
    expect(result.finishReason).toBe('stop');

    const toolMsg = session.getHistory().find((m) => m.toolCallId === 'c1');
    const part = toolMsg?.content[0];
    expect(part?.type).toBe('tool_result');
    if (part?.type === 'tool_result') {
      expect(part.isError).toBe(true);
      expect(part.content).toContain('timed out after 60ms');
      expect(part.content).toContain('勿盲目重发');
    }
  });

  it('工具声明的 timeoutMs 优先于全局值', async () => {
    const session = new Session();
    const llm = scriptedWithUsage([
      { reply: buildAssistantMessage('', [buildToolCall('slow', {}, 'c1')]) },
      { reply: buildAssistantMessage('收尾') },
    ]);
    const slowButOwnDeadline: Tool = { ...blocker('slow', false), timeoutMs: 40 };
    const loop = new AgentLoop({ freshTurns: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [slowButOwnDeadline], maxTurns: 3, toolTimeoutMs: 30_000 });
    const start = Date.now();
    await loop.run('x');
    const toolMsg = session.getHistory().find((m) => m.toolCallId === 'c1');
    expect(toolMsg?.content[0]?.type === 'tool_result' && (toolMsg.content[0] as { content: string }).content).toContain('timed out after 40ms');
    expect(Date.now() - start).toBeLessThan(1_000);  // 远小于全局 30s：用的是工具自带值
  });

  it('超时文案只含名字与配置常量——确定性：同输入两次投影/执行文案一致', async () => {
    const runOnce = async (): Promise<string> => {
      const session = new Session();
      const llm = scriptedWithUsage([
        { reply: buildAssistantMessage('', [buildToolCall('hang', {}, 'c1')]) },
        { reply: buildAssistantMessage('done') },
      ]);
      const loop = new AgentLoop({ freshTurns: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [blocker('hang', false)], maxTurns: 3, toolTimeoutMs: 30 });
      await loop.run('q');
      const m = session.getHistory().find((x) => x.toolCallId === 'c1');
      return m?.content[0]?.type === 'tool_result' ? m.content[0].content : '';
    };
    expect(await runOnce()).toBe(await runOnce());
  });

  it('运行级硬顶封顶"工具自声明"（评测预算闸）：有效截止 = min(声明, 顶)，不限也受顶', async () => {
    const runOnce = async (declared: number | undefined): Promise<string> => {
      const session = new Session();
      const llm = scriptedWithUsage([
        { reply: buildAssistantMessage('', [buildToolCall('hang', {}, 'c1')]) },
        { reply: buildAssistantMessage('done') },
      ]);
      const hang: Tool = { ...blocker('hang', false), ...(declared !== undefined ? { timeoutMs: declared } : {}) };
      const loop = new AgentLoop({ freshTurns: 0, maxParallelTools: 8, toolResultReserveMs: 0, llm, session, tools: [hang], maxTurns: 3, toolTimeoutMs: 60_000, toolTimeoutCapMs: 40 });
      const start = Date.now();
      await loop.run('q');
      // 声明 30s、全局 60s，但顶是 40ms：必须远早于两者返回，否则顶形同虚设。
      expect(Date.now() - start).toBeLessThan(2_000);
      const m = session.getHistory().find((x) => x.toolCallId === 'c1');
      return m?.content[0]?.type === 'tool_result' ? m.content[0].content : '';
    };
    const note = await runOnce(30_000);
    expect(note).toContain('timed out after 40ms');
    // "不限"（工具无声明且全局为 0）也要被顶住：否则 0+顶=不限。
    expect(await runOnce(0)).toContain('timed out after 40ms');
    // 封顶文案仍守确定性纪律（只含名与配置常量）。
    expect(await runOnce(30_000)).toBe(note);
  });
});

describe('运行级取消', () => {
  it('剩余预算封顶最后一次工具调用；不再开下一轮', async () => {
    const session = new Session();
    const llm = scriptedWithUsage([
      { reply: buildAssistantMessage('', [buildToolCall('hang', {}, 'c1')]) },
      { reply: buildAssistantMessage('不可到达') },
    ]);
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolResultReserveMs: 0, llm, session, tools: [{ ...blocker('hang', true), timeoutMs: 60_000 }],
      maxTurns: 3, toolTimeoutCapMs: 30_000, remainingWorkMs: () => 35 });
    const result = await loop.run('q');
    expect(result.finishReason).toBe('cancelled');
    expect(result.turns).toBe(1);
    expect(session.getHistory().map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
  }, 1500);

  it('预算撞线时已完成的调用保留真实结果（不得谎称"未产出结果"）', async () => {
    // 工具瞬间成功返回、同一 tick 内预算也到期：race 已选定赢家，此时改写成"没有结果"
    // 会让副作用已发生的事实与历史不符（重放与审计都会失真）。
    const session = new Session();
    const llm = scriptedWithUsage([
      { reply: buildAssistantMessage('', [buildToolCall('fast', {}, 'c1')]) },
      { reply: buildAssistantMessage('不该被调用') },
    ]);
    // remaining 必须真的递减：写成常函数则预算永不归零，这个用例什么也没钉。
    let remaining = 120;
    const fast: Tool = {
      ...blocker('fast', false),
      execute: async () => { remaining = 0; return { ok: true, data: '真实产出' }; },
    };
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [fast], maxTurns: 3, remainingWorkMs: () => remaining });
    const result = await loop.run('q');
    const toolMsg = session.getHistory().find((m) => m.toolCallId === 'c1');
    const part = toolMsg?.content[0];
    expect(part?.type).toBe('tool_result');
    if (part?.type === 'tool_result') {
      expect(part.isError).toBe(false);
      expect(part.content).toBe('真实产出');
      expect(part.content).not.toContain('no result was produced');
    }
    expect(result.finishReason).toBe('budget'); // 预算归零后下一轮轮首即停，与用户取消分开记账
    expect(result.error).toContain('工作预算已用尽');
    // 第二次模型调用没发生：窗口里只有一条 assistant，配对完整。
    expect(session.getHistory().map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
  });

  it('工具窗口结束仍补齐回喂，并允许模型用已有结果作答', async () => {
    const session = new Session();
    const llm = scriptedWithUsage([
      { reply: buildAssistantMessage('', [buildToolCall('hang', {}, 'c1')]) },
      { reply: buildAssistantMessage('以现有资料作答') },
    ]);
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, llm, session, tools: [blocker('hang', false)], maxTurns: 3,
      remainingWorkMs: () => 50, toolResultReserveMs: 35, toolTimeoutCapMs: 5_000 });
    const result = await loop.run('q');
    const part = session.getHistory().find((m) => m.toolCallId === 'c1')?.content[0];
    expect(part?.type === 'tool_result' && part.content).toContain('工具工作窗口结束');
    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('以现有资料作答');
  });

  it('收束轮不声明工具；模型仍请求工具时补一次无工具收束调用，仍只补回执不发下一轮', async () => {
    const session = new Session();
    let requests = 0;
    let offeredTools: ChatOptions['tools'];
    let askedToFinalize = false;
    const llm: LLMProvider = {
      model: 'test',
      async chat(messages, options) {
        requests += 1;
        offeredTools = options?.tools;
        askedToFinalize = messages.at(-1)?.role === 'user' && JSON.stringify(messages.at(-1)).includes('工具阶段已结束');
        // 第一次仍要工具；补的那次收束调用给真答案。
        return requests === 1
          ? { message: buildAssistantMessage('', [buildToolCall('hang', {}, 'final-call')]) }
          : { message: buildAssistantMessage('以已有证据作答') };
      },
      async *chatStream() {yield { type: 'end' };},
    };
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, llm, session, tools: [blocker('hang', false)], maxTurns: 4,
      remainingWorkMs: () => 20, toolResultReserveMs: 25 });
    const result = await loop.run('q');
    expect(result.finishReason).toBe('stop');
    expect(result.finalized).toBe(true);
    expect(result.text).toBe('以已有证据作答');
    expect(requests).toBe(2);
    expect(offeredTools).toBeUndefined();
    expect(askedToFinalize).toBe(true);
    expect(session.getHistory().map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  it('收束窗内工具被拒且收束调用也失败：finalized_failed，不是 cancelled', async () => {
    const session = new Session();
    let requests = 0;
    const llm: LLMProvider = {
      model: 'test',
      async chat() {
        requests += 1;
        // 两次都仍要工具：收束调用拿不到答案，模拟"讨不回"。
        return { message: buildAssistantMessage('', [buildToolCall('hang', {}, `c${requests}`)]) };
      },
      async *chatStream() {yield { type: 'end' };},
    };
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, llm, session, tools: [blocker('hang', false)], maxTurns: 4,
      remainingWorkMs: () => 20, toolResultReserveMs: 25 });
    const result = await loop.run('q');
    expect(requests).toBe(2);
    expect(result.finishReason).toBe('finalized_failed');
    expect(result.error).toContain('收束窗内工具被拒');
    // 配对完整：每个工具调用都有回执（收束窗内被拒 + 收束调用失败补的回执）。
    const calls = session.getHistory().filter((m) => m.role === 'assistant').flatMap((m) => m.toolCalls ?? []);
    const results = session.getHistory().filter((m) => m.role === 'tool');
    expect(results.length).toBe(calls.length);
  });

  it('采集中的模型请求跨线时取消它，仍给最终请求单独的信号和窗口', async () => {
    const session = new Session();
    const outer = new AbortController();
    let remaining = 50;
    let requests = 0;
    const signals: Array<AbortSignal | undefined> = [];
    const llm: LLMProvider = {
      model: 'test',
      async chat(_messages, options) {
        requests += 1;
        const signal = options?.signal;
        signals.push(signal);
        if (requests === 1) {
          if (signal === undefined) {throw new Error('缺少采集截止信号');}
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => {remaining = 25; resolve();}, { once: true });
          });
          throw signal.reason;
        }
        return { message: buildAssistantMessage('最终答案') };
      },
      async *chatStream() {yield { type: 'end' };},
    };
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, llm, session, maxTurns: 4, remainingWorkMs: () => remaining, toolResultReserveMs: 25 });
    const result = await loop.run('q', undefined, undefined, outer.signal);
    expect(result.text).toBe('最终答案');
    expect(requests).toBe(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]).toBe(outer.signal);
    expect(outer.signal.aborted).toBe(false);
  });

  it('收尾预留已触线，不调用模型', async () => {
    const session = new Session();
    const llm = scriptedWithUsage([{ reply: buildAssistantMessage('不可到达') }]);
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, maxTurns: 3, remainingWorkMs: () => 0 });
    expect((await loop.run('q')).finishReason).toBe('budget');
    expect(session.getHistory().map((m) => m.role)).toEqual(['user']);
  });
  it('已 abort 的 signal：轮首即停，finishReason=cancelled，配对不破', async () => {
    const session = new Session();
    const llm = scriptedWithUsage([{ reply: buildAssistantMessage('不该被调用') }]);
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [], maxTurns: 3 });
    const ac = new AbortController();
    ac.abort();
    const result = await loop.run('q', undefined, undefined, ac.signal);
    expect(result.finishReason).toBe('cancelled');
    // 轮首即停：user 已进窗口（历史事实），但模型一次都没被调用——用量缺席即证据。
    expect(result.usage).toBeUndefined();
    expect(session.getHistory().filter((m) => m.role === 'assistant')).toHaveLength(0);
  });

  it('工具执行中取消：本轮补全配对、立即收场，已发生用量并入', async () => {
    const session = new Session();
    session.append(createMessage({ role: 'system', content: 's' }));
    const llm = new UsageProvider([
      {
        message: buildAssistantMessage('', [
          buildToolCall('hang', {}, 'c1'),
          buildToolCall('hang', {}, 'c2'),   // 第二个调用还没执行就取消——必须补"已取消"而非缺席
        ]),
        usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
      },
    ]);
    const ac = new AbortController();
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [blocker('hang', true)], maxTurns: 5 });
    const running = loop.run('q', undefined, undefined, ac.signal);
    setTimeout(() => {ac.abort();}, 30);
    const result = await running;

    expect(result.finishReason).toBe('cancelled');
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 2, totalTokens: 12 }); // 取消前的用量照记
    const history = session.getHistory();
    const callMsg = history.find((m) => m.toolCalls !== undefined && m.toolCalls.length === 2);
    expect(callMsg?.toolCalls?.map((c) => c.id)).toEqual(['c1', 'c2']);
    // 两个调用都有 tool 回链——wire 合法（continue 重放不会拿到孤儿调用）。
    const ids = history.filter((m) => m.role === 'tool').map((m) => m.toolCallId);
    expect(ids).toEqual(expect.arrayContaining(['c1', 'c2']));
    for (const id of ['c1', 'c2']) {
      const m = history.find((x) => x.toolCallId === id);
      expect(m?.content[0]?.type === 'tool_result' && (m.content[0] as { content: string }).content).toContain('cancelled by the user');
    }
    expect(result.turns).toBe(1);
  });

  it('取消文案确定性（fold/continue 纪律）：两段独立运行的取消消息逐字一致', async () => {
    const once = async (): Promise<readonly string[]> => {
      const session = new Session();
      const llm = scriptedWithUsage([{ reply: buildAssistantMessage('', [buildToolCall('hang', {}, 'c1')]) }]);
      const ac = new AbortController();
      ac.abort(); // 预取消：执行器入口即回"已取消"
      const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [blocker('hang', true)], maxTurns: 3 });
      await loop.run('q', undefined, undefined, ac.signal);
      return session.getHistory()
        .filter((m) => m.role === 'tool')
        .map((m) => m.content[0]?.type === 'tool_result' ? m.content[0].content : '');
    };
    expect(await once()).toEqual(await once());
  });
});

describe('凭据文件拉黑', () => {
  it('secretReadNote 命中名单、放过寻常路径', () => {
    for (const p of ['config.json', './config.json', '.env', 'input/.env.local', 'input/cookies.txt', 'cookies_firefox.txt', 'src/../config.json'.replace('src/../', '')]) {
      expect(secretReadNote(p), p).toBeDefined();
    }
    for (const p of ['src/config/schema.ts', 'config.example.json', 'output/text/cookies-recipe.md', 'profiles/spider.json']) {
      expect(secretReadNote(p), p).toBeUndefined();
    }
  });

  it('三个读工具在入口拒读且文案说明后果', async () => {
    const readers: Array<[string, Tool, Record<string, unknown>]> = [
      ['file-read', new FileReadTool({ root: '/tmp/nonexistent-root' }), { filename: 'config.json' }],
      ['input-read', new InputReadTool({ inputDir: '/tmp/nonexistent-input' }), { filename: 'cookies.txt' }],
      ['document-read', new DocumentReadTool({ root: '/tmp/nonexistent-root' }), { filename: 'config.json' }],
    ];
    for (const [name, tool, args] of readers) {
      const r = await tool.execute(args, ctx);
      expect(r.ok, `${name} 竟放行了凭据`).toBe(false);
      if (!r.ok) {expect(r.error).toContain('含凭据');}
    }
  });
});

describe('读回喂口径补齐', () => {
  it('list-dir 大目录过截断闸门', async () => {
    // /proc 之类不可控——直接对当前项目 docs 目录跑，断言字符串存在且长度受限。
    const tool = new ListDirTool({ root: process.cwd() });
    const r = await tool.execute({ path: '.' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.data.length).toBeLessThanOrEqual(20_000 + 100);}
  });

  it('search-file 模型面参数为蛇形 max_results；旧驼峰键显式拒绝', async () => {
    const tool = new SearchFileTool({ root: process.cwd() });
    const r = await tool.execute({ query: 'fold', max_results: 2 }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      // 数的是**命中条数**而不是输出行数：回报末尾可以带省略说明（“已达上限…”），
      // 那些行以全角括号开头。按总行数断言会把“功能变好了”误判成“参数没生效”。
      const hits = r.data.split('\n').filter((l) => l !== '' && !l.startsWith('（'));
      expect(hits.length).toBeLessThanOrEqual(2);
      expect(hits.length).toBeGreaterThan(0);
    }
    // 静默剥键会让模型误以为参数生效（A-2 锁定的意图）：顶层未知键必须报错并提示核对参数名。
    const stale = await tool.execute({ query: 'fold', maxResults: 2 }, ctx);
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error).toContain('maxResults');
      expect(stale.error).toContain('核对参数名');
    }
  });

  it('bulk 归类靠结构化前缀而非文案子串', () => {
    expect(REUSE_NOTICE_PREFIX).toBe('已下过，复用现有文件');
    // 防回归：若某天正常下载回报里出现"复用"二字，includes('复用') 会误归类——startsWith 前缀不会。
    const lookalike = '已下载 output/x.md（服务端提示：连接可复用）';
    expect(lookalike.includes('复用')).toBe(true);
    expect(lookalike.startsWith(REUSE_NOTICE_PREFIX)).toBe(false);
  });
});
