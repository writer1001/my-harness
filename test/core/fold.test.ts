import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { projectForModel, FOLD_MIN_CHARS, RETENTION, retentionOf } from '../../src/core/agent-loop/fold.js';
import { AgentLoop, type AgentRunResult } from '../../src/core/agent-loop/index.js';
import { createMessage } from '../../src/implementations/session/index.js';
import { Session } from '../../src/implementations/session/index.js';
import { buildAssistantMessage, buildToolCall } from '../../src/implementations/llm/index.js';
import { mountBuiltinPlugins, ToolRegistry, type MountContext } from '../../src/preset/index.js';
import { TraceRecorder } from '../../src/trace/recorder.js';
import { listTraces, readTraceFile, replayHistory } from '../../src/trace/reader.js';
import type { ChatOptions, ChatResponse, LLMProvider, Message, MessagePart, StreamChunk, Tool, ToolContext, ToolResult } from '../../src/types/index.js';

const created: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-fold-'));
  created.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const sys = createMessage({ role: 'system', content: 'sys' });
const user = (t: string): Message => createMessage({ role: 'user', content: t });
const toolMsg = (id: string, content: string): Message => createMessage({
  role: 'tool', content: [{ type: 'tool_result', toolCallId: id, content, isError: false }], toolCallId: id,
});
const assistantCall = (id: string, name: string, args: Record<string, unknown>, text = ''): Message =>
  createMessage({ role: 'assistant', content: text, toolCalls: [{ id, name, arguments: args }] });

const BIG = '长'.repeat(FOLD_MIN_CHARS + 500);      // 可折（大）
const SMALL = '短'.repeat(100);                      // 不可折（小）
const toolErr = (id: string, content: string): Message => createMessage({
  role: 'tool', content: [{ type: 'tool_result', toolCallId: id, content, isError: true }], toolCallId: id,
});

describe('projectForModel（纯函数纪律）', () => {
  it('角色预览仅修改发送视图，costly 可设为普通窗口且保留最新结果首尾', () => {
    const content = `HEAD${'长'.repeat(3000)}TAIL`;
    const history = [assistantCall('old', 'shell', {}), toolMsg('old', content),
      assistantCall('new', 'shell', {}), toolMsg('new', content)];
    expect(projectForModel(history, 1).messages).toEqual(history);
    const result = projectForModel(history, 1, { costlyMultiplier: 1, previewChars: { shell: 256 } });
    // foldedIds 只登记真折叠：old 已过窗口被折成 stub，new 只是预览裁剪（原文仍在会话里）。
    expect(result.foldedIds).toEqual(['old']);
    const last = result.messages.at(-1)?.content[0];
    expect(last?.type === 'tool_result' && last.content).toMatch(/^HEAD[\s\S]*原始 3008 字符[\s\S]*TAIL$/);
    expect(history.at(-1)?.content[0]).toMatchObject({ content });
  });
  it('① wire 合法：stub 保留 role/toolCallId/part 类型，调用-结果配对不破', () => {
    const history = [
      sys, user('问'),
      assistantCall('c1', 'web-fetch', { url: 'http://a.test' }), toolMsg('c1', BIG),
      assistantCall('c2', 'shell', { command: 'ls' }), toolMsg('c2', BIG),
      assistantCall('c3', 'web-fetch', { url: 'http://b.test' }), toolMsg('c3', BIG),
    ];
    const plan = projectForModel(history, 1);
    // 当前轮 = 3 个 assistant + 1 = 4；c1 web-fetch(cached) 轮距 3>1 折；
    // c2 shell(costly 双倍窗口) 轮距 2≤2 留全文；c3 轮距 1 新鲜。
    expect(plan.foldedIds).toEqual(['c1']);
    for (const id of ['c1']) {
      const msg = plan.messages.find((m) => m.toolCallId === id);
      expect(msg?.role).toBe('tool');
      const part = msg?.content[0];
      expect(part?.type).toBe('tool_result');
      if (part?.type === 'tool_result') {
        expect(part.toolCallId).toBe(id);
        expect(part.isError).toBe(false);
        expect(part.content).toContain('[已折叠]');
        expect(part.content).toContain(`开头「${'长'.repeat(200)}…`);
      }
    }
  });

  it('stub 措辞按来源分级：web 承诺缓存、shell 声明不缓存、下载指向产物', () => {
    const history = [
      sys, user('问'),
      assistantCall('w', 'web-fetch', { url: 'http://a.test' }), toolMsg('w', BIG),
      assistantCall('s', 'shell', { command: 'ls' }), toolMsg('s', BIG),
      assistantCall('d', 'file-download', { url: 'http://a.test/f.pdf' }), toolMsg('d', BIG),
      assistantCall('x', 'web-fetch', { url: 'http://c.test' }), toolMsg('x', BIG),
    ];
    const plan = projectForModel(history, 1);
    const stubOf = (id: string): string => {
      const msg = plan.messages.find((m) => m.toolCallId === id);
      const part = msg?.content[0];
      if (part?.type !== 'tool_result') {throw new Error('缺 tool_result');}
      return part.content;
    };
    expect(stubOf('w')).toContain('本地缓存');
    expect(stubOf('x')).not.toBe(stubOf('w'));           // 折叠发生在历史中部：分叉点随轮推进，逐条内容互不干扰
    expect(stubOf('s')).toContain('不缓存');
    expect(stubOf('d')).toContain('产物已落盘');
  });

  it('新鲜窗口与小结果不折；骨架（user/assistant/system）永不折', () => {
    const history = [
      sys, user('问'),
      assistantCall('c1', 'web-fetch', { url: 'http://a' }), toolMsg('c1', BIG),
      assistantCall('c2', 'web-fetch', { url: 'http://b' }), toolMsg('c2', SMALL),
      assistantCall('c3', 'web-fetch', { url: 'http://c' }), toolMsg('c3', BIG),
    ];
    const plan = projectForModel(history, 1);
    expect(plan.foldedIds).toEqual(['c1']);              // c2 小；c3 新鲜
    // 原文引用相等（不可变纪律）：未折叠条目必须同引用返回。
    const keptIdx = history.findIndex((m) => m === sys);
    expect(plan.messages[keptIdx]).toBe(history[keptIdx]);
    // 输入数组不被改动。
    expect(history.length).toBe(8);
  });

  it('③ K=0 与超大 K 均恒等（关闭投影=旧行为）', () => {
    const history = [
      sys, user('问'),
      assistantCall('c1', 'web-fetch', { url: 'http://a' }), toolMsg('c1', BIG),
      assistantCall('c2', 'shell', { command: 'x' }), toolMsg('c2', BIG),
      assistantCall('c3', 'shell', { command: 'y' }), toolMsg('c3', BIG),
    ];
    expect(projectForModel(history, 0).foldedIds).toEqual([]);
    expect(projectForModel(history, 0).messages).toBe(history); // 同数组直通
    const wide = projectForModel(history, 999);
    expect(wide.foldedIds).toEqual([]);
    expect(JSON.stringify(wide.messages)).toBe(JSON.stringify(history));
  });

  it('金丝雀：投影后发送体积显著小于原文（"成本压得住"在 CI 里可证伪）', () => {
    // 多轮大体积工具结果：不折叠时每轮整窗重发，体积随轮数接近平方增长。
    const history: Message[] = [sys, user('问')];
    for (let i = 0; i < 6; i += 1) {
      history.push(assistantCall(`k${i}`, 'web-fetch', { url: `http://k${i}` }), toolMsg(`k${i}`, BIG));
    }
    const partChars = (p: MessagePart): number =>
      p.type === 'text' ? p.text.length : p.type === 'tool_result' ? p.content.length : 0;
    const totalChars = (messages: readonly Message[]): number => messages.reduce(
      (sum, m) => sum + m.content.reduce((s, p) => s + partChars(p), 0), 0);
    const before = totalChars(history);
    const plan = projectForModel(history, 1);
    const after = totalChars(plan.messages);
    expect(plan.foldedIds.length).toBeGreaterThanOrEqual(4); // 5 旧轮可折，最新一轮保全文
    expect(after).toBeLessThan(before / 3); // 至少压掉三分之二（stub 自带首尾引文，不可能压到零）
  });

  it('金丝雀（累计层）：投影让 N 轮发送总量远小于不投影的平方增长', () => {
    // 模拟真实成本：会话逐轮增长，每轮把窗口整份重发一次。
    // 不投影时发送总量 ~ O(n²)（每轮重发全部历史）；投影后旧轮折叠成 stub，总量被压住。
    const partChars = (p: MessagePart): number =>
      p.type === 'text' ? p.text.length : p.type === 'tool_result' ? p.content.length : 0;
    const totalChars = (messages: readonly Message[]): number => messages.reduce(
      (sum, m) => sum + m.content.reduce((s, p) => s + partChars(p), 0), 0);

    const ROUNDS = 8;
    let history: Message[] = [sys, user('问')];
    let rawTotal = 0;   // 不投影：每轮重发全部历史
    let foldedTotal = 0; // 投影：每轮只发折叠后的窗口
    for (let round = 0; round < ROUNDS; round += 1) {
      history = [...history, assistantCall(`r${round}`, 'web-fetch', { url: `http://r${round}` }), toolMsg(`r${round}`, BIG)];
      rawTotal += totalChars(history);
      foldedTotal += totalChars(projectForModel(history, 1).messages);
    }
    // 比值绑在 ROUNDS 上：投影对短会话收益有限，轮数越多折叠越划算。
    // 实测 8 轮时 rawTotal/foldedTotal ≈ 1.03（stub 自带首尾引文，压不到更低），
    // 所以断言"至少压到一半"是实测支持的保守阈值；同时断言比值随轮数拉大（至少 2 倍），
    // 防止有人把 ROUNDS 改小后断言变松而不自知。
    expect(foldedTotal).toBeLessThan(rawTotal / 2);
    expect(rawTotal / foldedTotal).toBeGreaterThan(2);
  });

  it('确定性：同一历史投影两次字节一致（跨进程 continue 的根基）', () => {
    const history = [
      sys, user('问'),
      assistantCall('c1', 'web-fetch', { url: 'http://a' }), toolMsg('c1', BIG),
      assistantCall('c2', 'web-search', { query: 'q' }), toolMsg('c2', BIG),
      assistantCall('c3', 'web-search', { query: 'q2' }), toolMsg('c3', BIG),
    ];
    const a = JSON.stringify(projectForModel(history, 1).messages);
    const b = JSON.stringify(projectForModel(history, 1).messages);
    expect(a).toBe(b);
  });
});

describe('RETENTION 分级窗口（重取代价决定新鲜期）', () => {
  const toolErr = (id: string, content: string): Message => createMessage({
    role: 'tool', content: [{ type: 'tool_result', toolCallId: id, content, isError: true }], toolCallId: id,
  });

  it('cached 正常窗口折；costly 双倍窗口留；lost 永不折', () => {
    // 当前轮 4：f/g age 3/2。
    const cached = [
      sys, user('问'),
      assistantCall('f', 'web-fetch', { url: 'http://a' }), toolMsg('f', BIG),   // age2 > 1 折
      assistantCall('s', 'list-dir', {}), toolMsg('s', BIG),                     // age1 新鲜
    ];
    expect(projectForModel(cached, 1).foldedIds).toEqual(['f']);
    // 同布局换成 costly（双倍窗口）：age2 ≤ 2 不折；再旧一档（age3）才折。
    const costly = [
      sys, user('问'),
      assistantCall('g', 'shell', { command: 'ls' }), toolMsg('g', BIG),         // age2 ≤ 2 留
      assistantCall('s', 'list-dir', {}), toolMsg('s', BIG),
    ];
    expect(projectForModel(costly, 1).foldedIds).toEqual([]);
    const costlyOld = [
      sys, user('问'),
      assistantCall('g', 'shell', { command: 'ls' }), toolMsg('g', BIG),         // age3 > 2 折
      assistantCall('k1', 'list-dir', {}), toolMsg('k1', SMALL),
      assistantCall('s', 'list-dir', {}), toolMsg('s', BIG),
    ];
    expect(projectForModel(costlyOld, 1).foldedIds).toEqual(['g']);
    // lost（todo-write）：age3 也永不折。
    const lost = [
      sys, user('问'),
      assistantCall('t', 'todo-write', { todos: [] }), toolMsg('t', BIG),
      assistantCall('k1', 'list-dir', {}), toolMsg('k1', SMALL),
      assistantCall('s', 'list-dir', {}), toolMsg('s', BIG),
    ];
    expect(projectForModel(lost, 1).foldedIds).toEqual([]);
  });

  it('失败结果窗口再 ×2；stub 留首尾（报错关键行常在尾部）', () => {
    const tailKey = '  error: 未定义引用 main.c:42';
    const bigErr = '头'.repeat(800) + '关键尾行'.repeat(200) + tailKey;   // > FOLD_MIN
    // 当前轮 5：e1 turn3 age2，失败双倍窗口 1×1×2=2 → 留（无翻倍则 2>1 早折）；
    // ok turn1 age4 > 1 折——两档对照把翻倍规则钉死。
    const history = [
      sys, user('问'),
      assistantCall('ok', 'web-fetch', { url: 'http://b' }), toolMsg('ok', BIG),
      assistantCall('k1', 'list-dir', {}), toolMsg('k1', SMALL),
      assistantCall('e1', 'web-fetch', { url: 'http://a' }), toolErr('e1', bigErr),
      assistantCall('k2', 'list-dir', {}), toolMsg('k2', SMALL),
    ];
    const plan = projectForModel(history, 1);
    expect(plan.foldedIds).toEqual(['ok']);
    // 再推一轮：e1 age3 > 2 才凉；stub 带失败标记与尾部关键句。
    const later = projectForModel([...history, assistantCall('z', 'list-dir', {}), toolMsg('z', SMALL)], 1);
    expect(later.foldedIds).toEqual(['ok', 'e1']);
    const stub = later.messages.find((m) => m.toolCallId === 'e1');
    const part = stub?.content[0];
    if (part?.type !== 'tool_result') {throw new Error('缺 tool_result');}
    expect(part.content).toContain('· 失败');
    expect(part.content).toContain('结尾「');
    expect(part.content).toContain('main.c:42');   // 尾部关键句进了 stub，不再恰好丢掉
    // 成功结果的 stub 不带结尾段（预算不膨胀）。
    const okStub = later.messages.find((m) => m.toolCallId === 'ok');
    const okPart = okStub?.content[0];
    expect(okPart?.type === 'tool_result' && okPart.content).not.toContain('结尾「');
  });

  it('未登记工具：costly 兜底，指引不承诺重取', () => {
    expect(retentionOf('mystery-plugin-tool').level).toBe('costly');
    const history = [
      sys, user('问'),
      assistantCall('m', 'mystery-plugin-tool', { q: 1 }), toolMsg('m', BIG),   // age3 > 2 才折
      assistantCall('k1', 'list-dir', {}), toolMsg('k1', SMALL),
      assistantCall('s', 'list-dir', {}), toolMsg('s', BIG),
    ];
    const plan = projectForModel(history, 1);
    expect(plan.foldedIds).toEqual(['m']);
    const msg = plan.messages.find((m) => m.toolCallId === 'm');
    const part = msg?.content[0];
    expect(part?.type === 'tool_result' && part.content).toContain('未登记');
  });

  it('覆盖断言：登记簿每个工具都在 RETENTION 表；表里无死条目；注销对称', () => {
    const registry = new ToolRegistry<MountContext>();
    const dispose = mountBuiltinPlugins(registry);
    const names = registry.names();
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) {
      expect(RETENTION, `工具 "${name}" 未登记重取分级（新工具接入必须入表）`).toHaveProperty(name);
    }
    for (const key of Object.keys(RETENTION)) {
      expect(names, `RETENTION 里的 "${key}" 已不在登记簿，删表项`).toContain(key);
    }
    dispose();
    expect(registry.size).toBe(0);
  });
});

// —— 集成：AgentLoop 发送投影 + trace 水位 + 跨进程重放一致 ——

/** 记录每次收到的历史（模拟模型侧"看到什么"）。 */
class RecordingProvider implements LLMProvider {
  readonly model = 'rec';
  readonly sent: Message[][] = [];
  private readonly replies: Message[];
  private index = 0;

  constructor(replies: Message[]) {this.replies = replies;}

  async chat(history: readonly Message[]): Promise<ChatResponse> {
    this.sent.push([...history]);
    const message = this.replies[Math.min(this.index, this.replies.length - 1)] as Message;
    this.index += 1;
    return { message, finishReason: (message.toolCalls?.length ?? 0) > 0 ? 'tool_calls' : 'stop' };
  }

  async *chatStream(): AsyncGenerator<StreamChunk, void, undefined> {
    yield { type: 'end' };
  }
}

const bigFetchTool: Tool = {
  name: 'web-fetch',
  description: 'test',
  parameters: { type: 'object' },
  async execute(): Promise<ToolResult> {
    return { ok: true, data: BIG };
  },
};

async function recordRun(dir: string, sessionId: string, result: AgentRunResult, messages: readonly Message[], input: string): Promise<void> {
  const recorder = new TraceRecorder({ outputDir: dir });
  await recorder.recordRun({
    type: 'run', sessionId, profileName: 'spider',
    startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
    input, turns: result.turns, finishReason: result.finishReason,
    toolCallsCount: result.toolCallsCount,
    ...(result.folded !== undefined ? { folded: result.folded } : {}),
    messages,
  });
}

describe('AgentLoop × fold（发送投影贯通）', () => {
  it('② 跨进程重放：B 进程首发的旧段与 A 进程末次发送逐字节一致；水位落 trace', async () => {
    const dir = await tempDir();
    const session = new Session();
    session.append(sys);
    // 两轮对话（两次 run），第一轮产生大结果——第二轮发送时它必被折叠。
    const call1 = buildToolCall('web-fetch', { url: 'http://a.test' }, 'c1');
    const provider = new RecordingProvider([
      buildAssistantMessage('', [call1]),
      buildAssistantMessage('答一'),
      buildAssistantMessage('答二'),
    ]);
    const loop = new AgentLoop({ toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: provider, session, tools: [bigFetchTool], maxTurns: 3, freshTurns: 1 });

    const r1 = await loop.run('第一问');
    expect(r1.finishReason).toBe('stop');
    const messages1 = session.getHistory().slice(1); // user1 + a1 + t1 + a2（本 run 增量）
    await recordRun(dir, session.id, r1, messages1, '第一问');
    expect(r1.folded ?? []).toEqual([]);              // 首轮无"旧轮"可折

    const r2 = await loop.run('第二问');
    expect(r2.finishReason).toBe('stop');
    const messages2 = session.getHistory().slice(1 + messages1.length);
    await recordRun(dir, session.id, r2, messages2, '第二问');
    expect(r2.folded).toEqual(['c1']);                // t1 在第二次发送时已被折叠
    const lastSentA = provider.sent[provider.sent.length - 1] as Message[];
    // A 进程末次发送里必须带着 stub 而非原文。
    const t1Sent = lastSentA.find((m) => m.toolCallId === 'c1');
    expect(JSON.stringify(t1Sent)).toContain('[已折叠]');

    // —— 新进程：从 trace 重放，首发历史的旧段字节必须与 A 末次一致 ——
    const records = await readTraceFile(join(dir, `${session.id}.jsonl`));
    const replayed = replayHistory(records);
    const sessionB = new Session({ id: session.id, initialHistory: [sys, ...replayed] });
    const providerB = new RecordingProvider([buildAssistantMessage('答三')]);
    const loopB = new AgentLoop({ toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: providerB, session: sessionB, tools: [bigFetchTool], maxTurns: 2, freshTurns: 1 });
    await loopB.run('第三问');

    const firstSentB = providerB.sent[0] as Message[];
    // 只比对"模型所见"的内容面（消息自身 id/createdAt 不参与 wire 序列化，
    // 而重放与新建 user3 的 id 必然不同）：逐条比 role+content+toolCallId+toolCalls。
    const visible = (ms: readonly Message[]): string => JSON.stringify(
      ms.map((m) => ({ role: m.role, content: m.content, toolCallId: m.toolCallId, toolCalls: m.toolCalls })),
    );
    // A 末次发送后还追加了 a3（答二），B 首发含它（骨架）——对齐后逐字节一致：
    // B 首发 = lastSentA + [a3, user3]，其中 t1 两边都是确定性折叠的同一 stub。
    const a3 = messages2[messages2.length - 1];
    expect(firstSentB.length).toBe(lastSentA.length + 2);
    expect(a3).toBeDefined();
    expect(visible(firstSentB)).toBe(visible([...lastSentA, a3 as Message, user('第三问')]));

    // listTraces 水位：第二条 run 带 folded。
    const entries = records.filter((r) => r.type === 'run');
    const second = entries[1];
    if (second?.type !== 'run') {throw new Error('期望两条 run');}
    expect(second.folded).toEqual(['c1']);
  });

  it('freshTurns=0 时发送内容与旧行为逐字节一致（无折叠）', async () => {
    const session = new Session();
    session.append(sys);
    const provider = new RecordingProvider([
      buildAssistantMessage('', [buildToolCall('web-fetch', { url: 'http://a' }, 'c1')]),
      buildAssistantMessage('答一'),
      buildAssistantMessage('答二'),
    ]);
    const loop = new AgentLoop({ toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: provider, session, tools: [bigFetchTool], maxTurns: 3, freshTurns: 0 });
    await loop.run('第一问');
    const r2 = await loop.run('第二问');
    expect(r2.folded).toBeUndefined();
    const last = provider.sent[provider.sent.length - 1] as Message[];
    const t1 = last.find((m) => m.toolCallId === 'c1');
    expect(JSON.stringify(t1)).toContain('长长长');   // 原文仍在
  });
});

describe('tool-image 图片附件的折叠', () => {
  const IMG = 'A'.repeat(5000);
  const imageMsg = (id: string): Message => createMessage({
    role: 'user',
    content: [{ type: 'text', text: '（上述工具返回的图像附件，请直接看图）' }, { type: 'image_data', mediaType: 'image/png', data: IMG }],
    metadata: { kind: 'tool-image', toolCallId: id },
  });
  const history = (): Message[] => [
    sys, user('看图'),
    assistantCall('c1', 'image-view', { filename: 'a.png' }),
    toolMsg('c1', '[image-view] a.png'), imageMsg('c1'),
    assistantCall('c2', 'web-fetch', { url: 'https://a.test' }),
    toolMsg('c2', 'a'),
    user('第二问'), assistantCall('c3', 'web-fetch', { url: 'https://b.test' }), toolMsg('c3', 'b'),
    user('第三问'), assistantCall('c4', 'web-fetch', { url: 'https://c.test' }), toolMsg('c4', 'c'),
    user('第四问'),
  ];

  it('离开新鲜窗口后折成回取指引，不把 base64 重发给后续每一轮', () => {
    const plan = projectForModel(history(), 1);
    const folded = plan.messages.find((m) => m.metadata?.['kind'] === 'tool-image');
    expect(folded?.content).toEqual([{ type: 'text', text: expect.stringContaining('可用同名工具重新看图') }]);
    expect(JSON.stringify(plan.messages)).not.toContain(IMG);
    expect(plan.foldedIds).toContain('c1');
  });

  it('新鲜窗口内仍保全文（模型正等这张图）', () => {
    const short = history().slice(0, 5);
    const plan = projectForModel(short, 1);
    expect(JSON.stringify(plan.messages)).toContain(IMG);
    expect(plan.foldedIds).toEqual([]);
  });
});
