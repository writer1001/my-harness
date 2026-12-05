import { describe, expect, it } from 'vitest';
import { createMessage } from '../src/implementations/session/index.js';
import { replayHistory } from '../src/trace/reader.js';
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
