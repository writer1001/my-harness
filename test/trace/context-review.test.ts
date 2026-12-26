import { describe, expect, it } from 'vitest';
import { contextReviewRows, reviewContext, type ContextReview } from '../../src/observability/context-review.js';
import { formatContextReview } from '../../src/cli/trace.js';
import type { TraceRecord, TraceRunRecord } from '../../src/trace/recorder.js';
import type { Message, TokenUsage } from '../../src/types/index.js';

function textMsg(role: Message['role'], text: string, id = 'm'): Message {
  return { id, role, content: [{ type: 'text', text }], createdAt: 0 };
}
function toolMsg(content: string, id = 't'): Message {
  return {
    id, role: 'tool', toolCallId: 'c', createdAt: 0,
    content: [{ type: 'tool_result', toolCallId: 'c', content, isError: false }],
  };
}
function run(messages: readonly Message[], extra: Partial<TraceRunRecord> = {}): TraceRunRecord {
  return {
    type: 'run', sessionId: 's', profileName: 'p',
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:01.000Z',
    input: 'q', turns: 1, finishReason: 'stop', toolCallsCount: 0, messages,
    ...extra,
  };
}
const usage = (prompt: number, completion: number, cached?: number): TokenUsage => ({
  promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion,
  ...(cached !== undefined ? { cachedTokens: cached } : {}),
});
const row = (review: ContextReview, label: string): string | undefined =>
  contextReviewRows(review).find(([key]) => key === label)?.[1];

describe('reviewContext（离线上下文体检）', () => {
  it('空日志：全零、无用量、命中率缺席（不伪造 0）', () => {
    const review = reviewContext([]);
    expect(review).toMatchObject({
      records: 0, runs: 0, compactions: 0, folds: 0, messages: 0, chars: 0,
      toolChars: 0, toolShare: 0, duplicateChars: 0, duplicateShare: 0, largestMessageChars: 0,
    });
    expect(review.usage).toBeUndefined();
    expect(review.hitRate).toBeUndefined();
    expect(row(review, '提示 / 生成 token')).toBe('无');
    expect(row(review, '前缀缓存')).toBeUndefined();
  });

  it('字符口径：工具结果占比、重复占比、最大单条消息', () => {
    // user "hi"=2，两条相同 tool 结果各 5 → chars=12、toolChars=10、重复量=5、最大=5
    const records: readonly TraceRecord[] = [run([textMsg('user', 'hi'), toolMsg('ABCDE', 't1'), toolMsg('ABCDE', 't2')])];
    const review = reviewContext(records);
    expect(review).toMatchObject({
      records: 1, runs: 1, messages: 3, chars: 12, toolChars: 10,
      duplicateChars: 5, largestMessageChars: 5,
    });
    expect(review.toolShare).toBeCloseTo(10 / 12);
    expect(review.duplicateShare).toBeCloseTo(5 / 12);
    expect(row(review, '工具结果占比')).toBe('83% (10 字符)');
  });

  it('用量合并含压缩摘要调用；命中率按 cachedTokens / promptTokens', () => {
    const records: readonly TraceRecord[] = [
      run([textMsg('user', 'q')], { usage: usage(100, 20, 80) }),
      { type: 'compact', summary: '摘要', startMessageId: 'anchor-1', summaryMessageId: 'summary-1', usage: usage(50, 10, 40) },
      run([textMsg('assistant', 'a')], { usage: usage(50, 10) }),
    ];
    const review = reviewContext(records);
    expect(review.usage).toEqual({ promptTokens: 200, completionTokens: 40, totalTokens: 240, cachedTokens: 120 });
    expect(review.hitRate).toBeCloseTo(0.6);
    expect(review.compactions).toBe(1);
    expect(row(review, '前缀缓存')).toBe('缓存命中 60% (120)');
  });

  it('内联图片的 base64 计入体积与最大消息，审计看得见最大成本项', () => {
    const data = 'A'.repeat(1000);
    const records: readonly TraceRecord[] = [
      run([{
        ...textMsg('user', '看图'),
        content: [{ type: 'text', text: '看图' }, { type: 'image_data', mediaType: 'image/png', data }],
      }]),
    ];
    const review = reviewContext(records);
    expect(review.chars).toBe(2 + 1000);
    expect(review.largestMessageChars).toBe(1002);
  });

  it('折叠水位是各 run 末次投影之和；压缩正文不重复计入 chars', () => {
    const records: readonly TraceRecord[] = [
      run([textMsg('user', 'abcd')], { folded: ['a', 'b'] }),
      { type: 'compact', summary: '很长很长的摘要正文', startMessageId: 'anchor-1', summaryMessageId: 'summary-1' },
      run([textMsg('user', 'ef')], { folded: ['c'] }),
    ];
    const review = reviewContext(records);
    expect(review.folds).toBe(3);
    expect(review.compactions).toBe(1);
    expect(review.messages).toBe(2);
    expect(review.chars).toBe(6);
    expect(row(review, '续跑重放')).toBe('3 条记录需逐行解析');
  });

  it('tool_calls 参数计入 chars，但图像引用不计文本口径', () => {
    const message: Message = {
      id: 'm', role: 'assistant', createdAt: 0,
      content: [{ type: 'image_url', imageUrl: { url: 'https://a.test/i.png' } }],
      toolCalls: [{ id: 'c', name: 'web-fetch', arguments: { url: 'https://a.test' } }],
    };
    const review = reviewContext([run([message])]);
    expect(review.chars).toBe(JSON.stringify(message.toolCalls).length);
    expect(review.toolChars).toBe(0);
  });
});

describe('呈现层共用同一把尺', () => {
  it('CLI 排版带标题、指标行与续跑读放大仪表', () => {
    const out = formatContextReview([run([textMsg('user', 'hi')], { usage: usage(100, 20, 80) })]);
    expect(out).toContain('上下文体检');
    expect(out).toContain('工具结果占比');
    expect(out).toContain('前缀缓存');
    expect(out).toContain('缓存命中 80% (80)');
    expect(out).toContain('续跑重放');
  });

  it('有缓存写入量时体检表多一行；无写入量时整行缺席', () => {
    const withWrite = usage(100, 20, 80);
    const review = reviewContext([run([textMsg('user', 'hi')], {
      usage: { ...withWrite, cacheCreationTokens: 1200 },
    })]);
    expect(row(review, '缓存写入')).toBe('1.2k token');
    const without = reviewContext([run([textMsg('user', 'hi')], { usage: withWrite })]);
    expect(row(without, '缓存写入')).toBeUndefined();
  });
});
