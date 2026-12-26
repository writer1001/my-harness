/**
 * regression-suite.test.ts —— 跨模块边界的回归钉桩
 *
 * 每条断言打在一个具体的不变量上，而不是只碰到相邻代码。
 * 覆盖：流式结束原因、凭据文件拒写、压缩切点对齐与重放、流式重试判定、
 * 三家方言共用重试口径、Gemini 工具结果合并、fetch 重试口径、重复登记时刻、
 * 预算耗尽独立记账。这些用例跨多个模块，不表示它们属于同一领域；按主题目录归档只为收拢
 * 同一类回归钉桩。
 */
import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider } from '../../src/implementations/llm/openai-compatible.js';
import { AnthropicProvider } from '../../src/implementations/llm/anthropic-provider.js';
import { GeminiProvider } from '../../src/implementations/llm/gemini-provider.js';
import { fetchWithRetry } from '../../src/implementations/llm/retry.js';
import { FileWriteTool } from '../../src/implementations/tools/fs/file-write-tool.js';
import { FetchTool } from '../../src/implementations/tools/web/fetch-tool.js';
import { Session, createMessage, compactionStart } from '../../src/implementations/session/index.js';
import { AgentLoop } from '../../src/core/agent-loop/agent-loop.js';
import { buildAssistantMessage, buildToolCall } from '../../src/implementations/llm/index.js';
import { replayHistory } from '../../src/trace/index.js';
import type { TraceRecord } from '../../src/trace/recorder.js';
import { COMPACT_EVENT } from '../../src/trace/recorder.js';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JSONSchema, LLMProvider, Message } from '../../src/types/index.js';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';

const emptySchema: JSONSchema = { type: 'object', properties: {} };
const ctx = { sessionId: 't' };

describe('流式结束原因不被第二个 end 覆盖', () => {
  function lengthStreamProvider(doFetch: typeof fetch): LLMProvider {
    const provider = new OpenAICompatibleProvider({ supportsVision: false,
      name: 'test', apiKey: 'k', model: 'm', baseUrl: 'https://api.test', fetchImpl: doFetch, maxRetries: 0,
    });
    return {
      model: 'test',
      chat: () => provider.chat([]),
      chatStream: (history, options) => provider.chatStream(history, options),
    };
  }

  it('provider 层：网关忽略 stream:true 返回 application/json 时回放正文与 finishReason', async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: '直接答案 42' }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const provider = new OpenAICompatibleProvider({ supportsVision: false,
      name: 'test', apiKey: 'k', model: 'm', baseUrl: 'https://api.test', fetchImpl: doFetch, maxRetries: 0,
    });
    let text = '';
    let finish: string | undefined;
    for await (const chunk of provider.chatStream([], {})) {
      if (chunk.type === 'text-delta') {text += chunk.delta;}
      if (chunk.type === 'end' && chunk.finishReason !== undefined) {finish = chunk.finishReason;}
    }
    expect(text).toBe('直接答案 42');
    expect(finish).toBe('stop');
  });

  it('provider 层：length + [DONE] 只发一个带 finishReason 的 end', async () => {
    const body = [
      'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }),
      'data: [DONE]',
    ].join('\n\n') + '\n\n';
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 200 }));
    const provider = new OpenAICompatibleProvider({ supportsVision: false,
      name: 'test', apiKey: 'k', model: 'm', baseUrl: 'https://api.test', fetchImpl: doFetch, maxRetries: 0,
    });
    const chunks: Array<{ type: string; finishReason?: string }> = [];
    for await (const chunk of provider.chatStream([], {})) {chunks.push(chunk);}
    expect(chunks.filter((c) => c.type === 'end')).toHaveLength(1);
    expect(chunks.at(-1)?.finishReason).toBe('length');
  });

  it('loop 层：runStream 持续收到 length 空正文时不抛出丢轮，续写后走收束并如实报 error', async () => {
    const body = [
      'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }),
      'data: [DONE]',
    ].join('\n\n') + '\n\n';
    const doFetch = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as { stream?: boolean } : {};
      return parsed.stream === true
        ? new Response(body, { status: 200 })
        : new Response('unavailable', { status: 503 });
    });
    const llm = lengthStreamProvider(doFetch);
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session: new Session(), maxTurns: 2 });
    const result = await loop.runStream('q');
    expect(result.finishReason).toBe('error');
    expect(result.text).not.toBe('stop');
    expect(result.turns).toBe(2);
  });
});

describe('file-write 拒写凭据文件', () => {
  it('config.json / .env 被拒且磁盘内容不变', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'audit-fw-'));
    try {
      await writeFile(join(dir, 'config.json'), 'ORIGINAL', 'utf8');
      await writeFile(join(dir, '.env'), 'KEY=1', 'utf8');
      const tool = new FileWriteTool({ root: dir });
      for (const name of ['config.json', '.env']) {
        const result = await tool.execute({ filename: name, content: 'OVERWRITTEN' }, ctx);
        expect(result.ok).toBe(false);
        expect(result.ok === false && result.error).toContain('含凭据');
      }
      expect(await readFile(join(dir, 'config.json'), 'utf8')).toBe('ORIGINAL');
      expect(await readFile(join(dir, '.env'), 'utf8')).toBe('KEY=1');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('compact 不切断工具轮（session 与 trace 重放同尺）', () => {
  const calls = [{ id: 'c1', name: 'noop', arguments: {} }];
  const pair: Message[] = [
    createMessage({ role: 'assistant', content: '', toolCalls: calls }),
    createMessage({ role: 'tool', content: [{ type: 'tool_result', toolCallId: 'c1', content: 'result', isError: false }], toolCallId: 'c1' }),
  ];

  it('小 keepRecent 切在 assistant+tool 之间时整轮保留', () => {
    const history: Message[] = [
      createMessage({ role: 'user', content: 'q' }),
      createMessage({ role: 'assistant', content: 'first' }),
      ...pair,
      createMessage({ role: 'assistant', content: 'done' }),
    ];
    const session = new Session({ initialHistory: history });
    session.compact('摘要', 2);
    const out = session.getHistory();
    const callIds = new Set(out.flatMap((m) => (m.toolCalls ?? []).map((c) => c.id)));
    expect(out.filter((m) => m.role === 'tool').every((m) => m.toolCallId !== undefined && callIds.has(m.toolCallId))).toBe(true);
    expect(out.some((m) => m.role === 'assistant' && (m.toolCalls?.length ?? 0) > 0)).toBe(true);
  });

  it('compactionStart 防御分支不落到孤儿 tool 上', () => {
    // 历史末段是孤儿 tool（无对应 assistant），期望切点不能停在它上面
    const history: Message[] = [
      createMessage({ role: 'user', content: 'q' }),
      createMessage({ role: 'tool', content: [{ type: 'tool_result', toolCallId: 'orphan', content: 'x', isError: false }], toolCallId: 'orphan' }),
      createMessage({ role: 'assistant', content: 'done' }),
    ];
    const start = compactionStart(history, 2);
    expect(history[start]?.role).not.toBe('tool');
  });

  it('replayHistory 用同一把尺：压缩重放后工具配对完整', () => {
    const run = { type: 'run' as const, sessionId: 's', profileName: 'p', startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z', turns: 1, finishReason: 'stop' as const, input: 'q',
      messages: [
        createMessage({ role: 'user', content: 'q' }),
        createMessage({ role: 'assistant', content: 'first' }),
        ...pair,
      ], toolCallsCount: 2, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    const compact: TraceRecord = { type: COMPACT_EVENT, summary: '摘要', startMessageId: pair[0]?.id ?? '', summaryMessageId: 'summary-1' };
    const out = replayHistory([run, compact]);
    const callIds = new Set(out.flatMap((m) => (m.toolCalls ?? []).map((c) => c.id)));
    expect(out.filter((m) => m.role === 'tool').every((m) => m.toolCallId !== undefined && callIds.has(m.toolCallId))).toBe(true);
  });
});

describe('流式已吐字不再重试（且未吐字仍重试）', () => {
  it('第一流吐过 delta 后被 modelSignal 掐断：不重试（只靠预算，不传外部 signal）', async () => {
    const session = new Session();
    let calls = 0;
    let remaining = 40;
    const llm: LLMProvider = {
      model: 't',
      async chat() {calls += 1; return { message: buildAssistantMessage('ok') };},
      async *chatStream() {
        calls += 1;
        yield { type: 'text-delta', delta: '半截' };
        // 等到 modelSignal 的 40-30=10ms 截止触发，再抛它自己的 reason
        await new Promise((r) => setTimeout(r, 30));
        throw new Error('deadline');
      },
    };
    // remaining 固定 40、reserve 30 → modelSignal 10ms 后超时。
    // 第一流吐了字：modelFailure 因 emitted 不重试，直接 error 收场。
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, llm, session, maxTurns: 3, remainingWorkMs: () => remaining, toolResultReserveMs: 30 });
    const result = await loop.runStream('q');
    expect(calls).toBe(1);
    expect(result.finishReason).toBe('error');
  });

  it('对照：未吐过 delta 时被 modelSignal 掐断仍重试（不传外部 signal）', async () => {
    const session = new Session();
    let calls = 0;
    const llm: LLMProvider = {
      model: 't',
      async chat() {calls += 1; return { message: buildAssistantMessage('ok') };},
      async *chatStream() {
        calls += 1;
        if (calls === 1) {
          // 不吐字，等 modelSignal 的 10ms 截止触发后抛
          await new Promise((r) => setTimeout(r, 30));
          throw new Error('deadline');
        }
        yield { type: 'text-delta', delta: '重来' };
        yield { type: 'end', finishReason: 'stop' };
      },
    };
    // 第一流没吐字：modelFailure 走 retry 分支，第二轮才产出。
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, llm, session, maxTurns: 3, remainingWorkMs: () => 40, toolResultReserveMs: 30 });
    const result = await loop.runStream('q');
    expect(calls).toBe(2);
    expect(result.text).toBe('重来');
  });
});

describe('三家方言共用重试口径', () => {
  it('fetchWithRetry 对 429 重试并对 401 不重试', async () => {
    const doFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('busy', { status: 429 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const ok = await fetchWithRetry(doFetch, 'https://x.test', { method: 'POST' }, 2);
    expect(ok.status).toBe(200);
    expect(doFetch).toHaveBeenCalledTimes(2);

    const noRetry = vi.fn<typeof fetch>().mockResolvedValue(new Response('no', { status: 401 }));
    await fetchWithRetry(noRetry, 'https://x.test', {}, 3);
    expect(noRetry).toHaveBeenCalledTimes(1);
  });

  it('Anthropic 与 Gemini 接了重试：429 后成功', async () => {
    const okBody = JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    const aFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('busy', { status: 429 }))
      .mockResolvedValueOnce(new Response(okBody, { status: 200 }));
    const anthropic = new AnthropicProvider({ supportsVision: false, cacheControl: false, apiKey: 'k', model: 'm', baseUrl: 'https://x.test', fetchImpl: aFetch, maxRetries: 2 });
    expect((await anthropic.chat([])).finishReason).toBe('stop');
    expect(aFetch).toHaveBeenCalledTimes(2);

    const gOk = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
    const gFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('busy', { status: 429 }))
      .mockResolvedValueOnce(new Response(gOk, { status: 200 }));
    const gemini = new GeminiProvider({ supportsVision: false, apiKey: 'k', model: 'm', baseUrl: 'https://x.test', fetchImpl: gFetch, maxRetries: 2 });
    expect((await gemini.chat([])).finishReason).toBe('stop');
    expect(gFetch).toHaveBeenCalledTimes(2);
  });
});

describe('Gemini 连续 tool 结果并入同一 user content', () => {
  const okBody = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
  const toolMessage = (id: string, content: string): Message => createMessage({
    role: 'tool', content: [{ type: 'tool_result', toolCallId: id, content, isError: false }], toolCallId: id,
  });

  it('两条 tool 消息合并，contents 角色序列为 user / model / user', async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(okBody, { status: 200 }));
    const provider = new GeminiProvider({ supportsVision: false, apiKey: 'k', model: 'm', baseUrl: 'https://x.test', fetchImpl: doFetch, maxRetries: 0 });
    const calls = [{ id: 'a', name: 't1', arguments: {} }, { id: 'b', name: 't2', arguments: {} }];
    const history: Message[] = [
      createMessage({ role: 'user', content: '问题' }),
      createMessage({ role: 'assistant', content: '', toolCalls: calls }),
      toolMessage('a', 'A'),
      toolMessage('b', 'B'),
    ];
    await provider.chat(history);
    const sent = JSON.parse(String(doFetch.mock.calls[0]?.[1]?.body));
    const contents = sent.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents.map((c) => c.role)).toEqual(['user', 'model', 'user']);
    const toolContents = contents.filter((c) => c.parts.some((p) => 'functionResponse' in p));
    expect(toolContents).toHaveLength(1);
    expect(toolContents[0]?.parts).toHaveLength(2);
  });

  it('[user 文本, tool] 异常历史：工具结果不并进用户文本，另起一条 user content', async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(okBody, { status: 200 }));
    const provider = new GeminiProvider({ supportsVision: false, apiKey: 'k', model: 'm', baseUrl: 'https://x.test', fetchImpl: doFetch, maxRetries: 0 });
    const history: Message[] = [
      createMessage({ role: 'user', content: '问题' }),
      toolMessage('a', 'A'),
    ];
    await provider.chat(history);
    const sent = JSON.parse(String(doFetch.mock.calls[0]?.[1]?.body));
    const contents = sent.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents.map((c) => c.role)).toEqual(['user', 'user']);
    expect(contents[0]?.parts).toHaveLength(1); // 用户文本未被混入工具结果
    expect(contents[1]?.parts).toHaveLength(1);
  });
});

describe('FetchTool 默认重试口径与 maxRetries 一致', () => {
  it('默认路径对 429 重试两次（maxRetries=2），与 timeout 公式同口径', async () => {
    const doFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('busy', { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response('busy', { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }));
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), robotsDefault: 'ignore', allowPrivate: true, fetchImpl: doFetch, maxRetries: 2, retryDelayMs: 1 });
    const result = await tool.execute({ url: 'https://example.test/p' }, ctx);
    expect(doFetch).toHaveBeenCalledTimes(3);
    expect(result.ok).toBe(true);
  });
});

describe('重复登记按空闲间隔判定（慢工具也熔断）', () => {
  it('慢工具每次 70s、调用紧邻：第 4 次熔断（旧实现不会）', async () => {
    const session = new Session();
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const tool = {
        name: 'slow', description: 'stub', parameters: emptySchema,
        execute: async () => { now += 70_000; return { ok: true, data: 'same' }; },
      };
      const llm: LLMProvider = {
        model: 't',
        async chat() {return { message: buildAssistantMessage('', [buildToolCall('slow', {}, 'c1')]) };},
        async *chatStream() {yield { type: 'end' };},
      };
      const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [tool as never], maxTurns: 6 });
      await loop.run('q');
      const texts = session.getHistory().filter((m) => m.role === 'tool')
        .flatMap((m) => m.content.map((p) => (p.type === 'tool_result' ? p.content : '')));
      expect(texts.some((t) => t.includes('已连续返回相同结果'))).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('快工具每次 1ms：第 4 次同样熔断', async () => {
    const session = new Session();
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const tool = {
        name: 'fast', description: 'stub', parameters: emptySchema,
        execute: async () => { now += 1; return { ok: true, data: 'same' }; },
      };
      const llm: LLMProvider = {
        model: 't',
        async chat() {return { message: buildAssistantMessage('', [buildToolCall('fast', {}, 'c1')]) };},
        async *chatStream() {yield { type: 'end' };},
      };
      const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [tool as never], maxTurns: 6 });
      await loop.run('q');
      const texts = session.getHistory().filter((m) => m.role === 'tool')
        .flatMap((m) => m.content.map((p) => (p.type === 'tool_result' ? p.content : '')));
      expect(texts.some((t) => t.includes('已连续返回相同结果'))).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('预算耗尽独立记账（工具轮中途 + 轮首）', () => {
  it('轮首：remainingWorkMs 归零 → budget', async () => {
    const session = new Session();
    const llm: LLMProvider = {
      model: 't', async chat() {return { message: buildAssistantMessage('ok') };},
      async *chatStream() {yield { type: 'end' };},
    };
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, maxTurns: 3, remainingWorkMs: () => 0 });
    const result = await loop.run('q');
    expect(result.finishReason).toBe('budget');
    expect(result.error).toContain('工作预算已用尽');
  });

  it('工具轮中途：同轮第二个调用在入口看到 remaining<=0 → finishBudgetCall', async () => {
    const session = new Session();
    let remaining = 100;
    const tool = {
      name: 'consume', description: 'stub', parameters: emptySchema,
      execute: async () => { remaining = 0; return { ok: true, data: 'done' }; },
    };
    let calls = 0;
    const llm: LLMProvider = {
      model: 't',
      async chat() {
        calls += 1;
        return calls === 1
          // 两个串行调用：第一个把 remaining 置 0，第二个在 executeToolCall 入口被预算闸门拦下
          ? { message: buildAssistantMessage('', [buildToolCall('consume', {}, 'c1'), buildToolCall('consume', {}, 'c2')]) }
          : { message: buildAssistantMessage('不应到达') };
      },
      async *chatStream() {yield { type: 'end' };},
    };
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [tool as never], maxTurns: 3, remainingWorkMs: () => remaining });
    const result = await loop.run('q');
    expect(result.finishReason).toBe('budget');
    expect(result.error).toContain('工作预算已用尽');
    // finishBudgetCall 的回执确实进了窗口（证明走的是工具入口的预算分支，而非轮首）
    const texts = session.getHistory().filter((m) => m.role === 'tool')
      .flatMap((m) => m.content.map((p) => (p.type === 'tool_result' ? p.content : '')));
    expect(texts.some((t) => t.includes('工作预算已用尽'))).toBe(true);
  });
});
