/**
 * invalid-fetch-breaker.test.ts —— 同类无效抓取熔断
 *
 * 精确重复熔断只看同参数同结果，挡不住"换个分页参数继续抓页脚"消耗 webFetchQuota。
 * 本用例钉住：跨不同 URL 连续多次抓到极短/页脚内容后，下一次同工具调用直接短路，
 * 不再执行工具，且回执给出换通道指引；有效结果到来时计数清账。
 */
import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../../src/core/agent-loop/index.js';
import { buildAssistantMessage, buildToolCall, ScriptedLLMProvider } from '../../src/implementations/llm/index.js';
import { Session } from '../../src/implementations/session/index.js';
import type { JSONSchema, Tool, ToolResult } from '../../src/types/index.js';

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

/** 交替失败工具：按调用序号返回墙类错误或非墙类渲染错误，用于验证清零规则。 */
class MixedFailTool implements Tool {
  readonly name = 'web-render';
  readonly description = '假渲染工具';
  readonly parameters: JSONSchema = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] };
  readonly calls: string[] = [];
  async execute(args: unknown): Promise<ToolResult> {
    const url = typeof args === 'object' && args !== null && 'url' in args ? String((args as Record<string, unknown>).url) : '';
    this.calls.push(url);
    // 第 2 次抛一个非墙错误（页面导航中）：它不得把前面的墙计数清零。
    if (this.calls.length === 2) {return { ok: false, error: 'Render Error: unknown fetch failure', errorKind: 'network' };}
    return { ok: false, error: 'HTTP 403（Forbidden）', errorKind: 'policy' };
  }
}

describe('非墙失败不清空墙计数', () => {
  it('连续三次墙失败（中间夹一次非墙）后，下一次调用被短路', async () => {
    const tool = new MixedFailTool();
    const urls = ['https://zhihu.test/a', 'https://zhihu.test/b', 'https://zhihu.test/c', 'https://zhihu.test/d', 'https://zhihu.test/e'];
    const replies = [
      ...urls.map((u, i) => buildAssistantMessage('', [buildToolCall('web-render', { url: u }, `c${i}`)])),
      buildAssistantMessage('收束'),
    ];
    const session = new Session();
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 1, toolTimeoutCapMs: 0,
      toolResultReserveMs: 0, llm: new ScriptedLLMProvider('mock', replies), session, maxTurns: 20, tools: [tool] });
    await agent.run('题');
    // 第 5 次应被短路：tool.calls 停在 4，回执带域名与换源指引。
    expect(tool.calls.length).toBe(4);
    const notes = session.getHistory().filter((m) => m.role === 'tool').map((m) => m.content.find((p) => p.type === 'tool_result'));
    const last = notes[notes.length - 1];
    expect(last?.type === 'tool_result' && last.content).toContain('zhihu.test');
  });
});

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

/**
 * web-render 成功但正文为空、header 含长 URL 的工具：
 * 旧判据量整串，header ≥200 字符会把空正文误判为有效、清空墙计数；修复后量 `---` 之后的正文。
 */
class LongHeaderEmptyBodyTool implements Tool {
  readonly name = 'web-render';
  readonly description = '假渲染工具：长 header + 空正文';
  readonly parameters: JSONSchema = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] };
  readonly calls: string[] = [];
  async execute(args: unknown): Promise<ToolResult> {
    const url = typeof args === 'object' && args !== null && 'url' in args ? String((args as Record<string, unknown>).url) : '';
    this.calls.push(url);
    // header 含完整 URL，总长 >200；正文（`---` 之后）为空。
    const header = `[web-render/html] HTTP 200 · ${url}`;
    return { ok: true, data: `${header}\n---\n` };
  }
}

/** web-render 成功且正文正常（>200 字符）的工具：应判有效，不累加也不清零。 */
class ValidBodyRenderTool implements Tool {
  readonly name = 'web-render';
  readonly description = '假渲染工具：长 header + 正常正文';
  readonly parameters: JSONSchema = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] };
  readonly calls: string[] = [];
  async execute(args: unknown): Promise<ToolResult> {
    const url = typeof args === 'object' && args !== null && 'url' in args ? String((args as Record<string, unknown>).url) : '';
    this.calls.push(url);
    const header = `[web-render/html] HTTP 200 · ${url}`;
    return { ok: true, data: `${header}\n---\n${'正文内容 '.repeat(60)}` }; // 正文 >200 字符
  }
}

describe('web-render 的 header 不污染正文长度判据', () => {
  it('空正文 + 长 header 判无效：连续三次后下一次调用被短路', async () => {
    const tool = new LongHeaderEmptyBodyTool();
    const session = await wallLoop([tool], [
      'https://render.test/very/long/path/that/makes/header/over/two/hundred/chars?a=1&b=2&c=3',
      'https://render.test/very/long/path/that/makes/header/over/two/hundred/chars?a=1&b=2&c=4',
      'https://render.test/very/long/path/that/makes/header/over/two/hundred/chars?a=1&b=2&c=5',
      'https://render.test/very/long/path/that/makes/header/over/two/hundred/chars?a=1&b=2&c=6',
    ]);
    // 前 3 次执行并累加，第 4 次被短路：证明空正文被判无效（旧逻辑下会清零、4 次全执行）。
    expect(tool.calls).toHaveLength(3);
    const notes = session.getHistory().filter((m) => m.role === 'tool').map((m) => m.content.find((p) => p.type === 'tool_result'));
    const last = notes[notes.length - 1];
    expect(last?.type === 'tool_result' && last.content).toContain('render.test');
  });

  it('正常正文（>200 字符）+ 长 header 判有效：连续四次不短路', async () => {
    const tool = new ValidBodyRenderTool();
    const session = await wallLoop([tool], [
      'https://ok.test/very/long/path/that/makes/header/over/two/hundred/chars?a=1',
      'https://ok.test/very/long/path/that/makes/header/over/two/hundred/chars?a=2',
      'https://ok.test/very/long/path/that/makes/header/over/two/hundred/chars?a=3',
      'https://ok.test/very/long/path/that/makes/header/over/two/hundred/chars?a=4',
    ]);
    // 正文正常 → 判有效 → 不清零也不累加，四次全部执行。
    expect(tool.calls).toHaveLength(4);
    expect(session).toBeDefined();
  });
});

/**
 * 域名调用预算：平台硬墙的干耗（抖音空壳 1480 字、慢频道部分结果）既不是 403 也不是短正文，
 * invalidStreak 永远触发不了，模型会对同一域名反复开 web-fetch/web-render 直到超时。
 * 这个预算不看成败，只数对同一域名开了多少次取回；到顶即拒并催换路或收束。
 * 本工具每次返回 ok=true 且正文 >200 字（isInvalidFetch 判有效、不清零不累加），
 * 专测“内容看起来正常但同一域名反复调用”这条路径。
 */
class ProductiveShellTool implements Tool {
  readonly name = 'web-fetch';
  readonly description = '假取回工具：每次返回正常长度正文';
  readonly parameters: JSONSchema = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] };
  readonly calls: string[] = [];
  async execute(args: unknown): Promise<ToolResult> {
    const url = typeof args === 'object' && args !== null && 'url' in args ? String((args as Record<string, unknown>).url) : '';
    this.calls.push(url);
    return { ok: true, data: '正常长度的正文内容，'.repeat(30) };
  }
}

describe('域名调用预算：同一域名反复取回到顶即拒（平台硬墙干耗）', () => {
  it('同一 host 第 9 次起被拒并催换路/收束，前 8 次照常执行', async () => {
    const tool = new ProductiveShellTool();
    const urls = Array.from({ length: 12 }, (_, i) => `https://dead.test/page?i=${i}`);
    const session = await wallLoop([tool], urls);
    expect(tool.calls).toHaveLength(8);
    const notes = session.getHistory().filter((m) => m.role === 'tool')
      .map((m) => m.content.find((p) => p.type === 'tool_result'));
    const last = notes[notes.length - 1];
    expect(last?.type === 'tool_result' && last.content).toContain('dead.test');
    expect(last?.type === 'tool_result' && last.content).toContain('如实作答');
  });

  it('不同 host 各计各的：两个域名各 8 次都不触发', async () => {
    const tool = new ProductiveShellTool();
    const urls = [
      ...Array.from({ length: 8 }, (_, i) => `https://a.test/p?i=${i}`),
      ...Array.from({ length: 8 }, (_, i) => `https://b.test/p?i=${i}`),
    ];
    const session = await wallLoop([tool], urls);
    expect(tool.calls).toHaveLength(16);
    expect(session).toBeDefined();
  });
});
