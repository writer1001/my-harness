/**
 * final-answer.test.ts —— 被迫收场时的无工具收束调用
 *
 * 验证两条被迫收场路径（轮次耗尽 / 收束窗内工具被拒）都能讨回一次真结论，
 * 以及外部取消时不发起额外调用。
 */
import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../../src/core/agent-loop/agent-loop.js';
import { Session } from '../../src/implementations/session/index.js';
import { buildAssistantMessage, buildToolCall } from '../../src/implementations/llm/index.js';
import type { JSONSchema, LLMProvider, Tool } from '../../src/types/index.js';

const emptySchema: JSONSchema = { type: 'object', properties: {} };

function stubTool(): Tool {
  return {
    name: 'noop',
    description: 'stub',
    parameters: emptySchema,
    async execute() {return { ok: true, data: 'ok' };},
  };
}

describe('无工具收束调用', () => {
  it('轮次耗尽时补一次不带工具的调用讨回结论，并标记 finalized', async () => {
    const session = new Session();
    let calls = 0;
    const toolsOffered: Array<number | undefined> = [];
    const llm: LLMProvider = {
      model: 't',
      async chat(_messages, options) {
        calls += 1;
        toolsOffered.push(options?.tools?.length);
        return calls === 1
          ? { message: buildAssistantMessage('', [buildToolCall('noop', {}, 'c1')]) }
          : { message: buildAssistantMessage('收束后的真实答案') };
      },
      async *chatStream() {yield { type: 'end' };},
    };
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [stubTool()], maxTurns: 1 });
    const result = await loop.run('q');
    expect(calls).toBe(2);
    expect(toolsOffered).toEqual([1, undefined]);
    expect(result.finishReason).toBe('max_turns');
    expect(result.finalized).toBe(true);
    expect(result.text).toBe('收束后的真实答案');
    expect(session.getHistory().map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  it('收束调用失败或仍要工具时，照原样返回不覆盖，并把"讨不回"写进 error', async () => {
    const session = new Session();
    let calls = 0;
    const llm: LLMProvider = {
      model: 't',
      async chat() {
        calls += 1;
        return calls === 1
          ? { message: buildAssistantMessage('', [buildToolCall('noop', {}, 'c1')]) }
          : { message: buildAssistantMessage('', [buildToolCall('noop', {}, 'c2')]) };
      },
      async *chatStream() {yield { type: 'end' };},
    };
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [stubTool()], maxTurns: 1 });
    const result = await loop.run('q');
    expect(calls).toBe(2);
    expect(result.finalized).toBeUndefined();
    expect(result.text).toBe('');
    // 收束失败不把"缺席"读成"正常收场"：error 如实记下讨不回，收场原因仍是 max_turns。
    expect(result.error).toContain('收束调用未取回答案');
    expect(result.finishReason).toBe('max_turns');
  });

  it('finalAnswerCall: false 时不发起额外调用', async () => {
    const session = new Session();
    let calls = 0;
    const llm: LLMProvider = {
      model: 't',
      async chat() {
        calls += 1;
        return { message: buildAssistantMessage('', [buildToolCall('noop', {}, 'c1')]) };
      },
      async *chatStream() {yield { type: 'end' };},
    };
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [stubTool()], maxTurns: 1, finalAnswerCall: false });
    await loop.run('q');
    expect(calls).toBe(1);
  });
});
