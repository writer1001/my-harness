import { describe, expect, it } from 'vitest';
import { AgentLoop, type AgentEvent } from '../../src/core/agent-loop/index.js';
import { buildAssistantMessage, buildToolCall, ScriptedLLMProvider } from '../../src/implementations/llm/index.js';
import { Session } from '../../src/implementations/session/index.js';
import type { JSONSchema, Tool, ToolResult } from '../../src/types/index.js';

class EchoTool implements Tool {
  readonly name = 'echo';
  readonly description = '回显';
  readonly parameters: JSONSchema = { type: 'object' };
  async execute(args: unknown): Promise<ToolResult> {
    const text = typeof args === 'object' && args !== null && 'text' in args
      ? String((args as Record<string, unknown>).text ?? '') : '';
    return { ok: true, data: text };
  }
}

function collect(): { events: AgentEvent[]; onEvent: (e: AgentEvent) => void } {
  const events: AgentEvent[] = [];
  return { events, onEvent: (e) => {events.push(e);} };
}

const scripted = () => new ScriptedLLMProvider('mock', [
  buildAssistantMessage('', [buildToolCall('echo', { text: 'hi' })]),
  buildAssistantMessage('完成'),
]);

describe('AgentLoop 过程事件（阻塞式）', () => {
  it('llm-done → tool-start → tool-result → llm-done 顺序与字段', async () => {
    const { events, onEvent } = collect();
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: scripted(), session: new Session(), tools: [new EchoTool()], maxTurns: 5 });
    const result = await agent.run('做', undefined, onEvent);

    expect(result.finishReason).toBe('stop');
    expect(events.map((e) => e.type)).toEqual(['llm-done', 'tool-start', 'tool-result', 'llm-done']);

    const first = events[0];
    if (first?.type !== 'llm-done') {throw new Error('shape');}
    expect(first.turn).toBe(1);
    expect(first.toolCallCount).toBe(1);
    expect(first.ms).toBeGreaterThanOrEqual(0);

    const start = events[1];
    if (start?.type !== 'tool-start') {throw new Error('shape');}
    expect(start.name).toBe('echo');
    expect(start.args.text).toBe('hi');

    const res = events[2];
    if (res?.type !== 'tool-result') {throw new Error('shape');}
    expect(res.ok).toBe(true);
    expect(res.chars).toBe(2); // 'hi'

    const last = events[3];
    if (last?.type !== 'llm-done') {throw new Error('shape');}
    expect(last.turn).toBe(2);
    expect(last.toolCallCount).toBe(0);
  });

  it('未知工具：tool-result 以 ok=false 播报（错误回喂路径同样可见）', async () => {
    const { events, onEvent } = collect();
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
      llm: new ScriptedLLMProvider('mock', [
        buildAssistantMessage('', [buildToolCall('nope', {})]),
        buildAssistantMessage('算了'),
      ]),
      session: new Session(), tools: [new EchoTool()], maxTurns: 5,
    });
    await agent.run('x', undefined, onEvent);
    const toolResult = events.find((e) => e.type === 'tool-result');
    expect(toolResult?.type === 'tool-result' && toolResult.ok).toBe(false);
  });
});

describe('AgentLoop 过程事件（流式）', () => {
  it('runStream 同样发事件且顺序一致', async () => {
    const { events, onEvent } = collect();
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: scripted(), session: new Session(), tools: [new EchoTool()], maxTurns: 5 });
    await agent.runStream('做', () => {}, undefined, onEvent);
    expect(events.map((e) => e.type)).toEqual(['llm-done', 'tool-start', 'tool-result', 'llm-done']);
  });
});
