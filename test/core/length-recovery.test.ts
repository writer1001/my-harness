/**
 * length-recovery.test.ts —— length 截断不丢整轮
 *
 * 思考型模型可能把输出预算耗在内部推理上而交回空正文 length。循环的契约是：
 * 有限续写 → 收束调用 → 保留已有正文/如实 error，绝不把异常抛给外层 turns=0 兜底；
 * 半截正文也不冒充正常 stop。
 */
import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../../src/core/agent-loop/index.js';
import { buildAssistantMessage, buildToolCall } from '../../src/implementations/llm/index.js';
import { Session } from '../../src/implementations/session/index.js';
import { extractText } from '../../src/core/agent-loop/messages.js';
import type { ChatOptions, ChatResponse, JSONSchema, LLMProvider, Message, StreamChunk, Tool, ToolResult } from '../../src/types/index.js';

interface ScriptedTurn {
  readonly text: string;
  readonly finishReason: string;
  readonly toolCall?: boolean;
  readonly throwAfterText?: string;
}

function mockProvider(
  streamTurns: readonly ScriptedTurn[], chatBehavior: 'ok' | 'throw', chatText = '收束答案', scriptForMainChat = false,
) {
  const state = { streamCalls: 0, chatCalls: 0, mainChatCalls: 0 };
  const llm: LLMProvider = {
    model: 'mock-length',
    async chat(_history: readonly Message[], _options: ChatOptions = {}): Promise<ChatResponse> {
      state.chatCalls += 1;
      if (scriptForMainChat) {
        const turn = streamTurns[Math.min(state.mainChatCalls, streamTurns.length - 1)]
          ?? { text: '', finishReason: 'length' };
        state.mainChatCalls += 1;
        return {
          message: turn.toolCall ? buildAssistantMessage(turn.text, [buildToolCall('lookup', { q: 'ok' }, 'call_len_1')]) : buildAssistantMessage(turn.text),
          finishReason: turn.finishReason,
        };
      }
      if (chatBehavior === 'throw') {throw new Error('salvage unavailable');}
      return { message: buildAssistantMessage(chatText), finishReason: 'stop' };
    },
    async *chatStream(_history: readonly Message[], _options: ChatOptions = {}): AsyncGenerator<StreamChunk, void, undefined> {
      const idx = Math.min(state.streamCalls, streamTurns.length - 1);
      state.streamCalls += 1;
      const turn = streamTurns[idx] ?? { text: '', finishReason: 'length' };
      if (turn.throwAfterText !== undefined) {
        yield { type: 'text-delta', delta: turn.throwAfterText };
        throw new Error('stream socket reset');
      }
      if (turn.text !== '') {yield { type: 'text-delta', delta: turn.text };}
      if (turn.toolCall) {
        yield { type: 'tool-call-delta', index: 0, id: 'call_len_1', name: 'lookup', argumentsDelta: '{"q":"ok"}' };
      }
      yield { type: 'end', finishReason: turn.finishReason };
    },
  };
  return { llm, state };
}

function makeLoop(llm: LLMProvider, tools: readonly Tool[] = [], maxTurns = 6): { loop: AgentLoop; session: Session } {
  const session = new Session();
  const loop = new AgentLoop({
    llm, session, maxTurns, tools,
    freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 2, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
  });
  return { loop, session };
}

class LookupTool implements Tool {
  readonly name = 'lookup';
  readonly description = '查事实';
  readonly parameters: JSONSchema = { type: 'object', properties: { q: { type: 'string' } } };
  calls = 0;
  async execute(): Promise<ToolResult> {
    this.calls += 1;
    return { ok: true, data: '查到的事实' };
  }
}

describe('length 截断恢复', () => {
  it('runStream：首次空正文 length 后续写一轮给出正常答案', async () => {
    const { llm, state } = mockProvider([
      { text: '', finishReason: 'length' },
      { text: '最终答案 42', finishReason: 'stop' },
    ], 'ok');
    const { loop, session } = makeLoop(llm);
    const result = await loop.runStream('原题');
    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('最终答案 42');
    expect(result.turns).toBe(2);
    expect(state.streamCalls).toBe(2);
    expect(state.chatCalls).toBe(0);
    const directive = session.getHistory().find((m) => m.role === 'user' && extractText(m).includes('压缩推理过程'));
    expect(directive).toBeDefined();
  });

  it('run 非流式：与 runStream 同构，空正文 length 后续写成功', async () => {
    const { llm, state } = mockProvider([
      { text: '', finishReason: 'length' },
      { text: '非流式答案', finishReason: 'stop' },
    ], 'ok', '收束答案', true);
    const { loop } = makeLoop(llm);
    const result = await loop.run('原题');
    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('非流式答案');
    expect(result.turns).toBe(2);
    expect(state.streamCalls).toBe(0);
  });

  it('连续空正文 length 有上限：转收束调用拿完整答案并标 finalized', async () => {
    const { llm, state } = mockProvider([{ text: '', finishReason: 'length' }], 'ok', '收束出的完整答案');
    const { loop } = makeLoop(llm);
    const result = await loop.runStream('长表格题');
    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('收束出的完整答案');
    expect(result.finalized).toBe(true);
    expect(result.turns).toBe(2);
    expect(state.streamCalls).toBe(2);
    expect(state.chatCalls).toBe(1);
  });

  it('length 半截正文：优先用收束完整答案；收束失败则保留半截正文且不记 stop', async () => {
    const completed = mockProvider([{ text: '| A |\n|---|', finishReason: 'length' }], 'ok', '| A |\n|---|\n| 1 |');
    const done = await makeLoop(completed.llm).loop.runStream('表格');
    expect(done.finishReason).toBe('stop');
    expect(done.text).toBe('| A |\n|---|\n| 1 |');

    const broken = mockProvider([{ text: '| A |\n|---|', finishReason: 'length' }], 'throw');
    const { loop, session } = makeLoop(broken.llm);
    const partial = await loop.runStream('表格');
    expect(partial.finishReason).toBe('error');
    expect(partial.text).toBe('| A |\n|---|');
    expect(partial.turns).toBe(1);
    const lastAssistant = [...session.getHistory()].reverse().find((m) => m.role === 'assistant');
    expect(lastAssistant !== undefined && extractText(lastAssistant)).toBe('| A |\n|---|');
  });

  it('流式中已吐出正文后连接断开：保留已产正文且不写入孤儿工具调用', async () => {
    const { llm } = mockProvider([{ text: '', finishReason: 'stop', throwAfterText: '已经写出的半截结论' }], 'ok');
    const { loop, session } = makeLoop(llm);
    const result = await loop.runStream('q');
    expect(result.finishReason).toBe('error');
    expect(result.text).toBe('已经写出的半截结论');
    expect(result.turns).toBe(1);
    const last = session.getHistory().at(-1);
    expect(last?.role).toBe('assistant');
    expect(last?.toolCalls ?? []).toHaveLength(0);
  });

  it('minModelCutoffMs：非收束请求寿命低于阈值时不附加短 cutoff，模型自然跑完且不提前收束工具', async () => {
    const seenTools: number[] = [];
    let signalAbortedDuringCall = false;
    const llm: LLMProvider = {
      model: 'mock-deadline',
      async chat(): Promise<ChatResponse> {
        return { message: buildAssistantMessage('done'), finishReason: 'stop' };
      },
      async *chatStream(_history: readonly Message[], options: ChatOptions = {}): AsyncGenerator<StreamChunk, void, undefined> {
        seenTools.push(options.tools?.length ?? 0);
        if (options.tools !== undefined && options.tools.length > 0) {
          await new Promise((resolve) => {setTimeout(resolve, 60);});
          signalAbortedDuringCall = options.signal?.aborted ?? false;
          yield { type: 'tool-call-delta', index: 0, id: 'c1', name: 'lookup', argumentsDelta: '{"q":"a"}' };
          yield { type: 'end', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'text-delta', delta: '最终答案' };
        yield { type: 'end', finishReason: 'stop' };
      },
    };
    const tool = new LookupTool();
    const loop = new AgentLoop({
      llm, session: new Session(), maxTurns: 24, tools: [tool],
      freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 1, toolTimeoutCapMs: 0,
      toolResultReserveMs: 35_000, minModelCutoffMs: 15_000,
      remainingWorkMs: () => 41_000,
    });
    const result = await loop.runStream('原题');
    expect(signalAbortedDuringCall).toBe(false); // 60ms 内未被短 cutoff 掐断
    expect(tool.calls).toBeGreaterThanOrEqual(1); // 工具轮照常执行，不提前收束
    expect(result.text).toBe('最终答案');
  });

  it('length 但带工具调用：照常执行并补齐配对，后续正常作答', async () => {
    const tool = new LookupTool();
    const { llm } = mockProvider([
      { text: '', finishReason: 'length', toolCall: true },
      { text: '基于查证作答', finishReason: 'stop' },
    ], 'ok');
    const { loop, session } = makeLoop(llm, [tool]);
    const result = await loop.runStream('q');
    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('基于查证作答');
    expect(tool.calls).toBe(1);
    const roles = session.getHistory().map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });
});
