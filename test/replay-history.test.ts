import { describe, expect, it } from 'vitest';
import { createMessage, createSummaryMessage, isOriginalSystem, isSummaryMessage, Session, SUMMARY_KIND } from '../src/implementations/session/index.js';
import { COMPACT_EVENT, replayHistory } from '../src/trace/index.js';
import type { Message } from '../src/types/index.js';
import type { TraceRecord } from '../src/trace/index.js';

const msg = (role: Message['role'], text: string): Message => createMessage({ role, content: text });

const run = (messages: Message[]): TraceRecord => ({
  type: 'run',
  sessionId: 's',
  profileName: 'spider',
  startedAt: 'x',
  endedAt: 'x',
  input: 'q',
  turns: 1,
  finishReason: 'stop',
  toolCallsCount: 0,
  messages,
});

describe('replayHistory（run 追加 + compact 替换重放）', () => {
  it('无 compact 时逐条追加', () => {
    const records: TraceRecord[] = [
      run([msg('user', '第1问'), msg('assistant', '第1答')]),
      run([msg('user', '第2问'), msg('assistant', '第2答')]),
      run([msg('user', '第3问'), msg('assistant', '第3答')]),
    ];
    expect(replayHistory(records).length).toBe(6);
  });

  it('compact 事件用摘要替换更早消息', () => {
    const records: TraceRecord[] = [
      run([msg('user', '早期1'), msg('assistant', '早期2'), msg('user', '早期3'), msg('assistant', '早期4')]),
      { type: 'compact', summary: '摘要', keepRecent: 2 },
      run([msg('user', '后续问'), msg('assistant', '后续答')]),
    ];
    const history = replayHistory(records);
    // 摘要 + 保留 2 条 + 后续 2 条 = 5 条。
    expect(history.length).toBe(5);
    expect(history[0]?.role).toBe('system');
    expect(history[0]?.content).toEqual([{ type: 'text', text: '摘要' }]);
    expect(history[0]?.metadata).toEqual({ kind: 'summary' });
  });
});

/**
 * 压缩身份的共享声明（技术债收口处）。
 *
 * 为什么钉这一条："一次压缩"同时活在两层——窗口里是一条带标记的摘要消息，历史里是一条
 * 压缩事件。两侧各自维护字面量时，改了任何一侧都不会报错，而后果是续跑重放出的窗口与
 * 当时跑着的窗口不再是同一个对话（摘要被当成原始系统指令，或者重放时认不出压缩）。
 * 同形性只能靠测试兜：编译期看不出两个字符串各自变了什么。
 */
describe('压缩身份（会话层标记 × 记录层判别）', () => {
  const shape = (m: Message | undefined): unknown => (
    m === undefined ? m : { role: m.role, content: m.content, metadata: m.metadata });

  it('两层的取值各自固定，且由契约层类型钉住', () => {
    expect(COMPACT_EVENT).toBe('compact');
    expect(SUMMARY_KIND).toBe('summary');
  });

  it('实时压缩与重放压缩产出同形摘要（除身份与时间戳）', () => {
    const messages = [
      createMessage({ role: 'system', content: '原始指令' }),
      createMessage({ role: 'user', content: '早期一问' }),
      createMessage({ role: 'assistant', content: '早期一答' }),
      createMessage({ role: 'user', content: '近期二问' }),
      createMessage({ role: 'assistant', content: '近期二答' }),
    ];
    const session = new Session({ initialHistory: messages });
    session.compact('同一份摘要', 2);
    const live = session.getHistory().find(isSummaryMessage);

    const records: TraceRecord[] = [{ type: COMPACT_EVENT, summary: '同一份摘要', keepRecent: 2 }];
    const replayed = replayHistory(records).find(isSummaryMessage);

    // 形状完全一致：id 与 createdAt 是身份与时刻，不参与同形判定。
    expect(shape(live)).toEqual(shape(replayed));
    expect(live?.id === replayed?.id).toBe(false);
  });

  it('摘要不被当作原始系统指令，原始指令不被当作摘要', () => {
    const summary = createSummaryMessage('摘要');
    const system = createMessage({ role: 'system', content: '角色指令' });
    expect(isSummaryMessage(summary)).toBe(true);
    expect(isOriginalSystem(summary)).toBe(false);
    expect(isSummaryMessage(system)).toBe(false);
    expect(isOriginalSystem(system)).toBe(true);
    // 非 system 角色即使被人贴了同样标记也不算摘要（判定同时看角色）。
    expect(isSummaryMessage(createMessage({ role: 'user', content: 'x', metadata: { kind: SUMMARY_KIND } }))).toBe(false);
  });

  it('连续两次压缩只留最新一份摘要（重放不叠加）', () => {
    const records: TraceRecord[] = [
      run([createMessage({ role: 'system', content: '原始指令' }), createMessage({ role: 'user', content: '问' })]),
      { type: COMPACT_EVENT, summary: '摘要一', keepRecent: 1 },
      { type: COMPACT_EVENT, summary: '摘要二', keepRecent: 1 },
    ];
    const history = replayHistory(records);
    expect(history.filter(isSummaryMessage).map((m) => m.content)).toEqual([[{ type: 'text', text: '摘要二' }]]);
    // 如实记下当下的重建语义：每次 compact 都是整窗替换，上一份摘要落到 keepRecent 之外就消失。
    // 系统指令同受影响——它不在 keepRecent 里就会被挤掉，这正是"摘要不被当作原始指令"要紧的原因。
    expect(history.filter(isOriginalSystem)).toHaveLength(0);
    expect(history.map((m) => m.role)).toEqual(['system', 'user']);
  });
});
