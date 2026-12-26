/**
 * continue-compact.test.ts —— "从历史恢复后继续压缩与运行"的组合端到端
 *
 * 钉住三段链路在此前是测试缺口：重放窗口里摘要消息的身份（不得被当作原始 system）、
 * 恢复后再次压缩时旧摘要被并入新摘要而非留在窗口、以及压缩过的窗口能继续跑循环。
 * 全程零网络：LLM 用一个记录请求的假 Provider。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AgentLoop, compactSession } from '../../src/core/agent-loop/index.js';
import { buildAssistantMessage } from '../../src/implementations/llm/index.js';
import { createMessage, isOriginalSystem, Session, SUMMARY_KIND } from '../../src/implementations/session/index.js';
import { readTraceFile, replayHistory, resolveTracePath } from '../../src/trace/reader.js';
import { TraceRecorder } from '../../src/trace/recorder.js';
import type { ChatOptions, ChatResponse, LLMProvider, Message } from '../../src/types/index.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

/** 记录每次 chat 收到的窗口，返回固定文本——"旧摘要是否进了摘要输入"就靠它断言。 */
class RecordingProvider implements LLMProvider {
  readonly name = 'recording';
  readonly model = 'recording-model';
  readonly requests: Message[][] = [];
  constructor(private readonly replies: readonly string[]) {}
  async chat(messages: readonly Message[], _options?: ChatOptions): Promise<ChatResponse> {
    this.requests.push([...messages]);
    const text = this.replies[Math.min(this.requests.length - 1, this.replies.length - 1)] ?? '收';
    return { message: buildAssistantMessage(text), finishReason: 'stop' };
  }
  async *chatStream(): AsyncGenerator<never> {throw new Error('本测试不用流式');}
}

const qa = (n: number): Message[] => [
  createMessage({ role: 'user', content: `第${n}问` }),
  createMessage({ role: 'assistant', content: `第${n}答` }),
];

describe('continue + compact 组合', () => {
  it('重放窗口：摘要可识别、不当作原始 system；再压缩把旧摘要吞进新摘要；窗口可续跑', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myharness-cont-'));
    dirs.push(dir);
    const traceDir = join(dir, 'traces');

    // 落一份含压缩痕迹的历史：run(3 对) → compact(保留2) → run(1 对)。
    const rec = new TraceRecorder({ outputDir: traceDir });
    const firstRun = [...qa(1), ...qa(2), ...qa(3)];
    await rec.recordRun({
      type: 'run', sessionId: 'one', profileName: 'spider',
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:00.000Z',
      input: 'q1', turns: 3, finishReason: 'stop', toolCallsCount: 0,
      messages: firstRun,
    });
    await rec.recordCompaction('one', '早前摘要ABC', firstRun[4]?.id ?? '', 'summary-1');
    await rec.recordRun({
      type: 'run', sessionId: 'one', profileName: 'spider',
      startedAt: '2026-01-02T00:00:00.000Z', endedAt: '2026-01-02T00:00:30.000Z',
      input: 'q4', turns: 1, finishReason: 'stop', toolCallsCount: 0,
      messages: qa(4),
    });

    // 恢复链路（与 buildRuntime 的 restore 分支同构）。
    const records = await readTraceFile(resolveTracePath('one', traceDir));
    expect(records.length).toBe(3);
    const history = replayHistory(records);
    expect(history[0]?.metadata?.['kind']).toBe(SUMMARY_KIND);   // 头部是摘要
    expect(history.length).toBe(5);                              // 摘要 + 保留2 + 新2
    const session = new Session({ id: 'one', initialHistory: history });

    // 恢复后再压缩：阈值调到窗口之下，必须真的再压一次。
    const llm = new RecordingProvider(['新摘要XYZ', '续跑答案']);
    const compacted = await compactSession(session, llm, { enabled: true, maxMessages: 4, keepRecent: 2 });
    expect(compacted.changed).toBe(true);

    const summaryRequest = llm.requests[0] ?? [];
    const rendered = summaryRequest.map((m) => m.content.filter((p) => p.type === 'text').map((p) => (p.type === 'text' ? p.text : '')).join('')).join('\n');
    expect(rendered).toContain('早前摘要ABC');                    // 旧摘要进入了摘要输入
    expect(rendered).toContain('第3答');                          // 未压缩的原文也在

    const window = session.getHistory();
    const systems = window.filter((m) => m.role === 'system');
    expect(systems).toHaveLength(1);                              // 窗口里唯一的 system 就是新摘要
    expect(systems[0]?.metadata?.['kind']).toBe(SUMMARY_KIND);
    expect(systems.filter(isOriginalSystem)).toHaveLength(0);     // 摘要不被当成原始 system
    expect(window.some((m) => m.content.some((p) => p.type === 'text' && p.text === '早前摘要ABC'))).toBe(false); // 旧摘要文本不再单独驻留

    // 压缩过的窗口继续跑循环：wire 上首条是 system（摘要），user 提问正常追加。
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, maxTurns: 5 });
    const run = await agent.run('继续做什么');
    expect(run.finishReason).toBe('stop');
    expect(run.text).toBe('续跑答案');
    const loopRequest = llm.requests[1] ?? [];
    expect(loopRequest[0]?.role).toBe('system');
    expect(loopRequest.at(-1)?.role).toBe('user');
  });

  it('摘要参与重放只来自 compact 事件；meta 不进窗口', () => {
    const records = replayHistory([
      { type: 'meta', kind: 'title', sessionId: 'x', title: 't', at: 'a', origin: 'default' },
      { type: 'run', sessionId: 'x', profileName: 'p', startedAt: 's', endedAt: 'e', input: 'q', turns: 1, finishReason: 'stop', toolCallsCount: 0, messages: qa(1) },
    ]);
    expect(records).toHaveLength(2);
    expect(records.map((m) => m.role)).toEqual(['user', 'assistant']); // 无 meta 混入，也无凭空摘要
    expect(records.every((m) => m.metadata?.['kind'] !== SUMMARY_KIND)).toBe(true);
  });
});
