/**
 * parallel-tools.test.ts —— 工具并行执行（D3）
 *
 * 钉住三条纪律：
 * 1. 声明 parallel 的相邻调用真正并发（墙钟≈单个耗时，而非累加）；
 * 2. 结果与事件严格按调用在消息里的索引顺序写回/发射，重放字节一致；
 * 3. 声明 serial（缺省）的调用仍逐个执行；取消时后续调用补齐回执，配对不破。
 */
import { describe, expect, it } from 'vitest';
import { AgentLoop, type AgentEvent } from '../../src/core/agent-loop/index.js';
import { buildAssistantMessage, buildToolCall, ScriptedLLMProvider } from '../../src/implementations/llm/index.js';
import { Session } from '../../src/implementations/session/index.js';
import type { JSONSchema, Tool, ToolConcurrency, ToolResult } from '../../src/types/index.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => {setTimeout(r, ms);});

let executionOrder: string[] = [];

/** 观察同时在飞的调用数与实测时长：给 delayTool 传进去即可测并发上限。
 * durations 记录每个调用**自己观察到的**耗时，用来把墙钟门槛归一到同一轮的实际时钟拖延——
 * 写在满负载下会抖（见下方两个时间断言的注释）。 */
interface Tracker { active: number; peak: number; durations: number[] }

/** 造一个延迟工具；只在显式给出 concurrency 时才落该字段（遵守 exactOptionalPropertyTypes）。 */
function delayTool(name: string, delayMs: number, concurrency?: ToolConcurrency, tracker?: Tracker): Tool {
  const parameters: JSONSchema = { type: 'object' };
  return {
    name,
    description: '延迟回显，用于观察并发',
    parameters,
    ...(concurrency !== undefined ? { concurrency } : {}),
    async execute(args: unknown): Promise<ToolResult> {
      const text = typeof args === 'object' && args !== null && 'text' in args
        ? String((args as Record<string, unknown>).text ?? '') : '';
      if (tracker !== undefined) {
        tracker.active += 1;
        tracker.peak = Math.max(tracker.peak, tracker.active);
      }
      const began = Date.now();
      await sleep(delayMs);
      if (tracker !== undefined) {
        tracker.active -= 1;
        tracker.durations.push(Date.now() - began);
      }
      executionOrder.push(text);
      return { ok: true, data: text };
    },
  };
}

function collect(): { events: AgentEvent[]; onEvent: (e: AgentEvent) => void } {
  const events: AgentEvent[] = [];
  return { events, onEvent: (e) => {events.push(e);} };
}

function textParts(session: Session): string[] {
  return session.getHistory()
    .filter((m) => m.role === 'tool')
    .flatMap((m) => m.content.filter((p) => p.type === 'tool_result').map((p) => (p.type === 'tool_result' ? p.content : '')));
}

describe('工具并行执行（D3）', () => {
  it('并行组里已取回的结果照实写回，不被后来发现的取消改写成"未产出结果"', async () => {
    // 组内一起起跑：索引靠后的调用完全可能先完成。若因为前一个被取消就把它的真实产出
    // 涂成取消 stub，记录就与事实不符（网络确实读过了），重放与审计随之失真。
    const hang: Tool = {
      name: 'hang', description: '永不返回', parameters: { type: 'object' }, concurrency: 'parallel',
      execute: () => new Promise<ToolResult>(() => {}),
    };
    const fast: Tool = {
      name: 'fast', description: '立刻返回', parameters: { type: 'object' }, concurrency: 'parallel',
      execute: async (): Promise<ToolResult> => ({ ok: true, data: '真实产出' }),
    };
    const session = new Session();
    const provider = new ScriptedLLMProvider('mock', [
      buildAssistantMessage('', [buildToolCall('hang', {}, 'c1'), buildToolCall('fast', {}, 'c2')]),
    ]);
    const ac = new AbortController();
    const loop = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: provider, session, tools: [hang, fast], maxTurns: 3 });
    const running = loop.run('q', undefined, undefined, ac.signal);
    setTimeout(() => {ac.abort();}, 20);
    const result = await running;
    expect(result.finishReason).toBe('cancelled');
    const byId = new Map(session.getHistory().filter((m) => m.role === 'tool')
      .map((m) => [m.toolCallId, m.content[0]]));
    expect(byId.has('c1')).toBe(true);
    const second = byId.get('c2');
    expect(second?.type).toBe('tool_result');
    if (second?.type === 'tool_result') {expect(second.content).toBe('真实产出');}
  });

  it('相邻 parallel 调用真并发：墙钟小于各发实测耗时之和', async () => {
    executionOrder = [];
    const delay = 150;
    const tracker: Tracker = { active: 0, peak: 0, durations: [] };
    const provider = new ScriptedLLMProvider('mock', [
      buildAssistantMessage('', [
        buildToolCall('a', { text: 'A' }),
        buildToolCall('b', { text: 'B' }),
        buildToolCall('c', { text: 'C' }),
      ]),
      buildAssistantMessage('完成'),
    ]);
    const tools = [delayTool('a', delay, 'parallel', tracker), delayTool('b', delay, 'parallel', tracker), delayTool('c', delay, 'parallel', tracker)];
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: provider, session: new Session(), tools, maxTurns: 5 });
    const start = Date.now();
    await agent.run('做');
    const elapsed = Date.now() - start;
    // 时间断言不拿标称 150ms 做算尺：73 个测试文件并行时定时器会被饿死，标称值与实际值
    // 不成比例，阈值就成了噪声放大器。改用**同一轮里实测到的各发耗时**做分母：
    // 串行时墙钟≈总和（比值→1），并发时≈最慢一发（比值→ 1/n）；阈值 0.8 两边都错不开。
    const sum = tracker.durations.reduce((a, b) => a + b, 0);
    expect(tracker.peak).toBe(3);
    expect(sum).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(sum * 0.8);
    expect(executionOrder).toHaveLength(3);
  });

  it('结果按调用索引写回窗口，与完成顺序无关；事件成对有序', async () => {
    executionOrder = [];
    // 第一个慢、后两个快：完成顺序必为 B、C、A，但写回必须 A、B、C。
    const provider = new ScriptedLLMProvider('mock', [
      buildAssistantMessage('', [
        buildToolCall('a', { text: 'A' }),
        buildToolCall('b', { text: 'B' }),
        buildToolCall('c', { text: 'C' }),
      ]),
      buildAssistantMessage('完成'),
    ]);
    const session = new Session();
    const { events, onEvent } = collect();
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
      llm: provider, session,
      tools: [delayTool('a', 120, 'parallel'), delayTool('b', 10, 'parallel'), delayTool('c', 10, 'parallel')],
      maxTurns: 5,
    });
    await agent.run('做', undefined, onEvent);

    // 执行完成顺序是快的先（B、C 先于 A），但窗口写回按调用索引 A、B、C。
    expect(executionOrder).toEqual(['B', 'C', 'A']);
    expect(textParts(session)).toEqual(['A', 'B', 'C']);

    // 事件顺序：llm-done, (start,result)×3, llm-done；start/result 的 name 成对且按 A/B/C。
    expect(events.map((e) => e.type)).toEqual([
      'llm-done', 'tool-start', 'tool-result', 'tool-start', 'tool-result',
      'tool-start', 'tool-result', 'llm-done',
    ]);
    const starts = events.filter((e) => e.type === 'tool-start').map((e) => (e.type === 'tool-start' ? e.name : ''));
    expect(starts).toEqual(['a', 'b', 'c']);
    const results = events.filter((e) => e.type === 'tool-result').map((e) => (e.type === 'tool-result' ? e.name : ''));
    expect(results).toEqual(['a', 'b', 'c']);
  });

  it('缺省 serial 的工具仍逐个执行（完成顺序=调用顺序）', async () => {
    executionOrder = [];
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
      llm: new ScriptedLLMProvider('mock', [
        buildAssistantMessage('', [buildToolCall('slow-a', { text: 'A' }), buildToolCall('fast-b', { text: 'B' })]),
        buildAssistantMessage('完成'),
      ]),
      session: new Session(),
      tools: [delayTool('slow-a', 60), delayTool('fast-b', 1)], // 无 concurrency → serial
      maxTurns: 5,
    });
    await agent.run('做');
    expect(executionOrder).toEqual(['A', 'B']); // 即便 B 更快，也必须 A 先完成
  });

  it('并发上限分批执行：峰值不超过 cap，分批快于串行，结果仍按索引写回', async () => {
    executionOrder = [];
    const tracker: Tracker = { active: 0, peak: 0, durations: [] };
    const calls = ['a', 'b', 'c', 'd', 'e'].map((name) => buildToolCall(name, { text: name.toUpperCase() }));
    const session = new Session();
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
      llm: new ScriptedLLMProvider('mock', [buildAssistantMessage('', calls), buildAssistantMessage('完成')]),
      session,
      tools: ['a', 'b', 'c', 'd', 'e'].map((name) => delayTool(name, 40, 'parallel', tracker)),
      maxTurns: 5,
      maxParallelTools: 2,
    });
    const start = Date.now();
    await agent.run('做');
    const elapsed = Date.now() - start;
    const sum = tracker.durations.reduce((a, b) => a + b, 0);
    expect(tracker.peak).toBe(2);            // 同时在飞最多 2 个
    // 同上：阈值跟着实测时长走。5 个分 3 批≈0.6×总和，串行=1×总和。
    expect(elapsed).toBeLessThan(sum * 0.8);
    expect(textParts(session)).toEqual(['A', 'B', 'C', 'D', 'E']); // 分批不改重放顺序
  });

  it('缺省上限为 8；cap=1 时 parallel 声明退化为逐个执行', async () => {
    const many: Tracker = { active: 0, peak: 0, durations: [] };
    const nine = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
      llm: new ScriptedLLMProvider('mock', [
        buildAssistantMessage('', nine.map((n) => buildToolCall(n, { text: n }))),
        buildAssistantMessage('完成'),
      ]),
      session: new Session(),
      tools: nine.map((n) => delayTool(n, 5, 'parallel', many)),
      maxTurns: 5,
    });
    await agent.run('做');
    expect(many.peak).toBe(8);

    executionOrder = [];
    const one: Tracker = { active: 0, peak: 0, durations: [] };
    const serial = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
      llm: new ScriptedLLMProvider('mock', [
        buildAssistantMessage('', ['a', 'b', 'c'].map((n) => buildToolCall(n, { text: n }))),
        buildAssistantMessage('完成'),
      ]),
      session: new Session(),
      tools: ['a', 'b', 'c'].map((n) => delayTool(n, 5, 'parallel', one)),
      maxTurns: 5,
      maxParallelTools: 1,
    });
    await serial.run('做');
    expect(one.peak).toBe(1);
    expect(executionOrder).toEqual(['a', 'b', 'c']);
  });

  it('取消时：工具消息与调用一一配对，回执数量=调用数量', async () => {
    const controller = new AbortController();
    const session = new Session();
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0,
      llm: new ScriptedLLMProvider('mock', [
        buildAssistantMessage('', [
          buildToolCall('a', { text: 'A' }, 'id-a'),
          buildToolCall('b', { text: 'B' }, 'id-b'),
          buildToolCall('c', { text: 'C' }, 'id-c'),
        ]),
      ]),
      session,
      tools: [delayTool('a', 400), delayTool('b', 400), delayTool('c', 400)],
      maxTurns: 5,
    });
    const promise = agent.run('做', undefined, undefined, controller.signal);
    controller.abort();
    const result = await promise;
    expect(result.finishReason).toBe('cancelled');
    // 三条调用各有一条 tool 消息，调用-结果配对完整（wire 合法前提）。
    const toolMessages = session.getHistory().filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(3);
    expect(toolMessages.map((m) => m.toolCallId)).toEqual(['id-a', 'id-b', 'id-c']);
  });
});
