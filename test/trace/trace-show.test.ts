import { describe, expect, it } from 'vitest';
import { formatRecords } from '../../src/cli/trace.js';
import { createMessage } from '../../src/implementations/session/index.js';
import type { TraceRecord } from '../../src/trace/recorder.js';

// vitest 的 stdout 非 TTY：renderMarkdown 按设计透传原始 Markdown——
// 正好用这点断言排版结构（TTY 上色路径由 `dsh preview` 目检，不进断言集）。
const records: TraceRecord[] = [
  { type: 'meta', kind: 'title', sessionId: 's', title: 't', at: 'x', origin: 'auto' },
  {
    type: 'run', sessionId: 's', profileName: 'spider',
    startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
    input: '问个问题', turns: 2, finishReason: 'stop', toolCallsCount: 3,
    usage: { promptTokens: 100, completionTokens: 5, totalTokens: 105 },
    messages: [
      createMessage({ role: 'user', content: '问个问题' }),
      createMessage({ role: 'assistant', content: '## 小标题\n\n| 列 |\n|---|\n| 值 |\n\n正文。' }),
    ],
  },
];

describe('formatRecords（trace show 排版）', () => {
  it('块结构：摘要行 → 用户 → 回复:（独行）→ 正文 → 用量', () => {
    const out = formatRecords(records);
    const lines = out.split('\n');
    expect(lines[0]).toMatch(/^—— 运行 .+ · 2 轮 · 工具 3 次 ——$/);
    expect(out).toContain('用户: 问个问题');
    expect(out).toContain('回复:\n## 小标题');   // 正文整块另起，不被标签前缀挤歪
    expect(out).toContain('| 列 |');             // 非 TTY：原始 Markdown 透传
    expect(out).toContain('用量: 提示 100');
  });

  it('仅 meta 无 run → 空输出（meta 不是一次问答）', () => {
    expect(formatRecords([records[0] as TraceRecord])).toBe('');
  });

  it('error 收尾的 run 也展示（未收敛无回复 + 错误行）', () => {
    const out = formatRecords([{
      ...records[1], finishReason: 'error', error: 'boom',
      messages: [createMessage({ role: 'user', content: '问个问题' })], // 无 assistant 回复
    } as TraceRecord]);
    expect(out).toContain('未收敛，无最终回复');
    expect(out).toContain('错误: boom');
  });
});
