/**
 * invalid-fetch-breaker.test.ts —— 同类无效抓取熔断
 *
 * 精确重复熔断只看同参数同结果，挡不住"换个分页参数继续抓页脚"消耗 webFetchQuota。
 * 本用例钉住：跨不同 URL 连续多次抓到极短/页脚内容后，下一次同工具调用直接短路，
 * 不再执行工具，且回执给出换通道指引；有效结果到来时计数清账。
 */
import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../src/core/agent-loop/index.js';
import { buildAssistantMessage, buildToolCall, ScriptedLLMProvider } from '../src/implementations/llm/index.js';
import { Session } from '../src/implementations/session/index.js';
import type { JSONSchema, Tool, ToolResult } from '../src/types/index.js';

class FooterTool implements Tool {
  readonly name = 'web-fetch';
  readonly description = '假抓取工具';
  readonly parameters: JSONSchema = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] };
  readonly calls: string[] = [];
  async execute(args: unknown): Promise<ToolResult> {
    const url = typeof args === 'object' && args !== null && 'url' in args ? String((args as Record<string, unknown>).url) : '';
    this.calls.push(url);
    return { ok: true, data: `地址：广东 | 电话：020-12345678 ?page=${url.length}` }; // 每次略不同但都是页脚
  }
}

function runLoop(tool: FooterTool, urls: readonly string[]): Promise<string> {
  const replies = [
    ...urls.map((u) => buildAssistantMessage('', [buildToolCall('web-fetch', { url: u }, `c${u.length}`)])),
    buildAssistantMessage('收束'),
  ];
  const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 1, toolTimeoutCapMs: 0,
    toolResultReserveMs: 0, llm: new ScriptedLLMProvider('mock', replies), session: new Session(), maxTurns: 20, tools: [tool] });
  return agent.run('题').then((r) => r.text);
}

describe('同类无效抓取熔断', () => {
  it('跨不同 URL 连续抓到短页脚后短路，不再执行工具并给出换通道指引', async () => {
    const tool = new FooterTool();
    await runLoop(tool, ['https://a.test/list.htm?page=1', 'https://a.test/list.htm?page=2',
      'https://a.test/list.htm?page=3', 'https://a.test/list.htm?page=4']);
    expect(tool.calls).toHaveLength(3);
  });

  it('回执文本包含换源与如实报缺口指引且不执行第 4 次调用', async () => {
    const tool = new FooterTool();
    const replies = [
      ...[1, 2, 3, 4].map((n) => buildAssistantMessage('', [buildToolCall('web-fetch', { url: `https://a.test/p${n}` }, `c${n}`)])),
      buildAssistantMessage('收束'),
    ];
    const session = new Session();
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 1, toolTimeoutCapMs: 0,
      toolResultReserveMs: 0, llm: new ScriptedLLMProvider('mock', replies), session, maxTurns: 20, tools: [tool] });
    await agent.run('题');
    expect(tool.calls).toHaveLength(3);
    const notes = session.getHistory().filter((m) => m.role === 'tool').map((m) => m.content.find((p) => p.type === 'tool_result'));
    const last = notes[3];
    expect(last?.type === 'tool_result' && last.content).toContain('换源');
    expect(last?.type === 'tool_result' && last.content).toContain('缺口如实标注');
  });
});

/** 硬失败工具：返回 ok:false 的墙类错误，且不executed 计数。 */
class WallTool implements Tool {
  readonly name: string;
  readonly description = '假取回工具';
  readonly parameters: JSONSchema = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] };
  readonly calls: string[] = [];
  constructor(name: string) {this.name = name;}
  async execute(args: unknown): Promise<ToolResult> {
    const url = typeof args === 'object' && args !== null && 'url' in args ? String((args as Record<string, unknown>).url) : '';
    this.calls.push(url);
    return { ok: false, error: `HTTP 502（Bad Gateway）${url}`, errorKind: 'network' };
  }
}

/** 超时类失败：不该计入墙熔断，换通道可能就好了。 */
class TimeoutTool implements Tool {
  readonly name = 'web-fetch';
  readonly description = '假取回工具';
  readonly parameters: JSONSchema = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] };
  readonly calls: string[] = [];
  async execute(args: unknown): Promise<ToolResult> {
    this.calls.push(String(args));
    return { ok: false, error: '取回超时，换源重试', errorKind: 'timeout' };
  }
}

function wallLoop(tools: readonly Tool[], urls: readonly string[]): Promise<Session> {
  const replies = [
    ...urls.map((u, i) => buildAssistantMessage('', [buildToolCall(tools[i % tools.length]?.name ?? 'web-fetch', { url: u }, `c${i}`)])),
    buildAssistantMessage('收束'),
  ];
  const session = new Session();
  const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 1, toolTimeoutCapMs: 0,
    toolResultReserveMs: 0, llm: new ScriptedLLMProvider('mock', replies), session, maxTurns: 20, tools: [...tools] });
  return agent.run('题').then(() => session);
}

/** 自报 host 与参数 host 不同的工具：用于证明循环消费 unreachable 字段而非只解析参数。 */
class SelfReportingTool implements Tool {
  readonly name = 'platform-extract';
  readonly description = '假平台工具';
  readonly parameters: JSONSchema = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] };
  readonly calls: string[] = [];
  async execute(args: unknown): Promise<ToolResult> {
    this.calls.push(String(args));
    return { ok: false, error: 'HTTP 502（Bad Gateway）', errorKind: 'network', unreachable: { host: 'reported.test' } };
  }
}

describe('unreachable 字段被循环消费', () => {
  it('登记按工具自报的 host 计数，参数 host 不参与', async () => {
    const tool = new SelfReportingTool();
    const replies = [
      ...[1, 2, 3, 4].map((n) => buildAssistantMessage('', [buildToolCall('platform-extract', { url: `https://args.test/p${n}` }, `c${n}`)])),
      buildAssistantMessage('收束'),
    ];
    const session = new Session();
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 1, toolTimeoutCapMs: 0,
      toolResultReserveMs: 0, llm: new ScriptedLLMProvider('mock', replies), session, maxTurns: 20, tools: [tool] });
    await agent.run('题');
    // 若循环只读参数 host，第 4 次会被 args.test 的计数短路；读自报字段则 args.test 永远为 0，四次全执行。
    expect(tool.calls).toHaveLength(4);
    const notes = session.getHistory().filter((m) => m.role === 'tool').map((m) => m.content.find((p) => p.type === 'tool_result'));
    expect(notes.some((n) => n?.type === 'tool_result' && n.content.includes('args.test'))).toBe(false);
  });
});

describe('硬失败与按 host 跨工具熔断', () => {
  it('同一域名连续 502 三次后短路，不再执行第 4 次调用', async () => {
    const fetchTool = new WallTool('web-fetch');
    const renderTool = new WallTool('web-render');
    const session = await wallLoop([fetchTool, renderTool], [
      'https://wall.test/a', 'https://wall.test/b', 'https://wall.test/c', 'https://wall.test/d',
    ]);
    expect(fetchTool.calls.length + renderTool.calls.length).toBe(3);
    const notes = session.getHistory().filter((m) => m.role === 'tool').map((m) => m.content.find((p) => p.type === 'tool_result'));
    const last = notes[3];
    expect(last?.type === 'tool_result' && last.content).toContain('wall.test');
    expect(last?.type === 'tool_result' && last.content).toContain('换源');
  });

  it('不同域名各自计数，互不牵连；超时类失败不触发墙熔断', async () => {
    const tool = new WallTool('web-fetch');
    const session = await wallLoop([tool], [
      'https://a.test/1', 'https://b.test/1', 'https://a.test/2', 'https://b.test/2',
    ]);
    expect(tool.calls).toHaveLength(4); // 每域各 2 次，均未到阈值
    expect(session).toBeDefined();

    const timeout = new TimeoutTool();
    await wallLoop([timeout], ['https://t.test/1', 'https://t.test/2', 'https://t.test/3', 'https://t.test/4']);
    expect(timeout.calls).toHaveLength(4); // 超时不是墙，不短路
  });
});
