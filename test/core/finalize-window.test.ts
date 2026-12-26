/**
 * finalize-window.test.ts —— 收束窗的判定，以及 run 与 runStream 的同构钉子
 *
 * 为什么值得单独钉：
 * 1. 上一轮评测 6 题里 5 题 turns 恰等于 maxTurns，但留痕的 finishReason 全是 'stop'——
 *    "检索没做完就被迫收口"与"自然答完"同形，复盘时看不出来。`finalized` 就是为分开这两件事。
 * 2. run 与 runStream 此前各抄一遍收场判定；抽取成共用私有方法后，这条测试同时跑两个入口，
 *    任一路改坏收场语义都会当场分叉。
 */
import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../../src/core/agent-loop/index.js';
import { buildAssistantMessage, buildToolCall, ScriptedLLMProvider } from '../../src/implementations/llm/index.js';
import { Session } from '../../src/implementations/session/index.js';
import type { JSONSchema, Tool, ToolResult } from '../../src/types/index.js';

class EchoTool implements Tool {
  readonly name = 'echo';
  readonly description = '回显文本';
  readonly parameters: JSONSchema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
  async execute(args: unknown): Promise<ToolResult> {
    const text = typeof args === 'object' && args !== null ? String((args as Record<string, unknown>)['text'] ?? '') : '';
    return { ok: true, data: text };
  }
}

const twoTurns = (): ScriptedLLMProvider => new ScriptedLLMProvider('mock', [
  buildAssistantMessage('', [buildToolCall('echo', { text: '查一次' })]),
  buildAssistantMessage('答案'),
]);

describe('finalized：答案是否诞生在收束窗内', () => {
  it('轮次到顶那一轮才交卷 → stop 且 finalized', async () => {
    // 收束窗的前提是预留窗开关开着：toolResultReserveMs=0 等于"不为收束留时间"，
    // 轮次到顶就是普通的 max_turns，不是被迫作答。
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0,
      llm: twoTurns(), session: new Session(), tools: [new EchoTool()], maxTurns: 2, toolResultReserveMs: 1_000,
    });
    const result = await agent.run('做');
    expect(result).toMatchObject({ finishReason: 'stop', turns: 2, finalized: true });
  });

  it('剩余工作时间跌进预留窗 → 同一事实', async () => {
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0,
      llm: new ScriptedLLMProvider('mock', [buildAssistantMessage('直接答')]),
      session: new Session(), tools: [new EchoTool()], maxTurns: 9,
      toolResultReserveMs: 8_000, remainingWorkMs: () => 3_000,
    });
    const result = await agent.runStream('做', () => {});
    expect(result).toMatchObject({ finishReason: 'stop', turns: 1, finalized: true });
  });

  it('自然答完（未进收束窗）不带该字段：缺席表示"没有被迫"', async () => {
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: twoTurns(), session: new Session(), tools: [new EchoTool()], maxTurns: 9 });
    const result = await agent.run('做');
    expect(result.finishReason).toBe('stop');
    expect('finalized' in result).toBe(false);
  });
});

describe('run 与 runStream 同构（同脚本给同结论）', () => {
  it('多轮工具的用量、轮次、调用数与折叠水位两路一致', async () => {
    const block = async (maxTurns: number): Promise<{ a: unknown; b: unknown }> => {
      const a = await new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
        llm: twoTurns(), session: new Session(), tools: [new EchoTool()], maxTurns,
      }).run('做');
      let streamed = '';
      const b = await new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
        llm: twoTurns(), session: new Session(), tools: [new EchoTool()], maxTurns,
      }).runStream('做', (delta) => {streamed += delta;});
      expect(streamed).toBe('答案');
      return { a, b };
    };
    const { a, b } = await block(9);
    // 逐字段比对而非整对象：消息 id 与时间戳是每条消息自带的，不参与收场判定。
    const shape = (r: unknown): unknown => {
      const { text, turns, finishReason, toolCallsCount, usage, folded, finalized, error } = r as Record<string, unknown>;
      return { text, turns, finishReason, toolCallsCount, usage, folded, finalized, error };
    };
    expect(shape(b)).toEqual(shape(a));
    expect(shape(a)).toMatchObject({ finishReason: 'stop', turns: 2, toolCallsCount: 1 });
  });

  it('两路都在取消时给出同一收场（error 与 turns 同形）', async () => {
    const controller = new AbortController();
    controller.abort();
    const run = await new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: twoTurns(), session: new Session(), tools: [new EchoTool()], maxTurns: 5 })
      .run('做', 5, undefined, controller.signal);
    const stream = await new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: twoTurns(), session: new Session(), tools: [new EchoTool()], maxTurns: 5 })
      .runStream('做', () => {}, 5, undefined, controller.signal);
    expect(run).toMatchObject({ finishReason: 'cancelled', error: '已取消', turns: 1, toolCallsCount: 0 });
    expect(stream).toEqual(run);
  });
});
