import { describe, expect, it } from 'vitest';
import { createMessage, createSummaryMessage, isOriginalSystem, isSummaryMessage, Session, SUMMARY_KIND, compactionStart } from '../../src/implementations/session/index.js';
import { COMPACT_EVENT, replayHistory } from '../../src/trace/index.js';
import type { Message } from '../../src/types/index.js';
import type { TraceRecord } from '../../src/trace/index.js';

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
    const early = [msg('user', '早期1'), msg('assistant', '早期2'), msg('user', '早期3'), msg('assistant', '早期4')];
    const records: TraceRecord[] = [
      run(early),
      { type: 'compact', summary: '摘要', startMessageId: early[2]?.id ?? '', summaryMessageId: 'summary-1' },
      run([msg('user', '后续问'), msg('assistant', '后续答')]),
    ];
    const history = replayHistory(records);
    // 摘要 + 保留 2 条 + 后续 2 条 = 5 条。
    expect(history.length).toBe(5);
    expect(history[0]?.role).toBe('system');
    expect(history[0]?.content).toEqual([{ type: 'text', text: '摘要' }]);
    expect(history[0]?.metadata).toEqual({ kind: 'summary' });
    expect(history[0]?.id).toBe('summary-1');
  });

  it('锚点指向前一条摘要：摘要 id 稳定，双压缩重放与实时窗口逐字段同形', () => {
    const first = [msg('user', '早期1'), msg('assistant', '早期1答'), msg('user', '早期2'), msg('assistant', '早期2答'), msg('user', '近期1'), msg('assistant', '近期1答')];
    const session = new Session({ initialHistory: first });
    const c1 = session.compact('摘要一', 2);
    const later = [msg('user', '后续问'), msg('assistant', '后续答')];
    for (const m of later) {session.append(m);}
    const c2 = session.compact('摘要二', 5);
    // 第二次压缩的切点落在第一次的摘要上——锚点地址必须是可持久化的摘要身份。
    expect(c2.startMessageId).toBe(c1.summaryMessageId);

    const records: TraceRecord[] = [
      run(first),
      { type: COMPACT_EVENT, summary: '摘要一', startMessageId: c1.startMessageId, summaryMessageId: c1.summaryMessageId },
      run(later),
      { type: COMPACT_EVENT, summary: '摘要二', startMessageId: c2.startMessageId, summaryMessageId: c2.summaryMessageId },
    ];
    const replayed = replayHistory(records);
    const live = session.getHistory();
    expect(replayed.map((m) => m.id)).toEqual(live.map((m) => m.id));
    expect(replayed.map((m) => ({ role: m.role, content: m.content, metadata: m.metadata })))
      .toEqual(live.map((m) => ({ role: m.role, content: m.content, metadata: m.metadata })));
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

  it('实时压缩与重放压缩产出同形且身份稳定（摘要 id 复用，不重新生成）', () => {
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

    const records: TraceRecord[] = [
      run(messages),
      { type: COMPACT_EVENT, summary: '同一份摘要', startMessageId: messages[3]?.id ?? '', summaryMessageId: live?.id ?? '' },
    ];
    const replayed = replayHistory(records).find(isSummaryMessage);

    // 形状与身份完全一致：摘要 id 落盘复用；createdAt 是各自生成的时刻，不参与判定。
    expect(shape(live)).toEqual(shape(replayed));
    expect(live?.id).toBe(replayed?.id);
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
    const early = [createMessage({ role: 'system', content: '原始指令' }), createMessage({ role: 'user', content: '问' })];
    const records: TraceRecord[] = [
      run(early),
      { type: COMPACT_EVENT, summary: '摘要一', startMessageId: early[1]?.id ?? '', summaryMessageId: 'summary-1' },
      { type: COMPACT_EVENT, summary: '摘要二', startMessageId: early[1]?.id ?? '', summaryMessageId: 'summary-2' },
    ];
    const history = replayHistory(records);
    expect(history.filter(isSummaryMessage).map((m) => m.content)).toEqual([[{ type: 'text', text: '摘要二' }]]);
    // 如实记下当下的重建语义：每次 compact 都是整窗替换，上一份摘要落到 keepRecent 之外就消失。
    // 系统指令同受影响——它不在 keepRecent 里就会被挤掉，这正是"摘要不被当作原始指令"要紧的原因。
    expect(history.filter(isOriginalSystem)).toHaveLength(0);
    expect(history.map((m) => m.role)).toEqual(['system', 'user']);
  });

  it('锚点消息不在历史中：抛错，不重算、不静默兼容', () => {
    const records: TraceRecord[] = [
      run([msg('user', '问'), msg('assistant', '答')]),
      { type: COMPACT_EVENT, summary: '摘要', startMessageId: 'not-in-history', summaryMessageId: 'summary-1' },
    ];
    expect(() => replayHistory(records)).toThrow('compact 锚点消息不在历史中');
  });
});

describe('compactionStart 对 tool-image 附件的配对保护', () => {
  it('切点不落在 tool 结果与其图片附件之间，也不落在孤立附件上', () => {
    const call = createMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'image-view', arguments: {} }] });
    const tool = createMessage({ role: 'tool', content: [{ type: 'tool_result', toolCallId: 'c1', content: 'ok', isError: false }], toolCallId: 'c1' });
    const image = createMessage({ role: 'user', content: [{ type: 'image_data', mediaType: 'image/png', data: 'AAAA' }], metadata: { kind: 'tool-image', toolCallId: 'c1' } });
    const history = [msg('user', '看图'), call, tool, image, msg('assistant', '答')];
    // keepRecent=2 时期望切点停在 call 而不是 image（否则保留区以孤立附件开头）。
    const start = compactionStart(history, 2);
    expect(history[start]?.role).toBe('assistant');
    expect(history.slice(start).map((m) => m.role)).toEqual(['assistant', 'tool', 'user', 'assistant']);
  });
});
