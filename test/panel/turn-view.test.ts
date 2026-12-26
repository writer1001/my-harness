import { describe, expect, it } from 'vitest';
import { formatToolLabel, summaryLine, createTurnViewer } from '../../src/cli/turn-view.js';
import type { AgentRunResult } from '../../src/core/agent-loop/index.js';

// vitest 环境非 TTY：stderrStyle 退化为恒等，可直接断纯文本。

describe('formatToolLabel（工具参数摘要）', () => {
  it('web-search 显示带引号的查询词', () => {
    expect(formatToolLabel('web-search', { query: 'typescript 测试' })).toBe('“typescript 测试”');
  });

  it('长查询词截断：引号内总显示宽不超上限', () => {
    const label = formatToolLabel('web-search', { query: 'x'.repeat(60) });
    expect(label).toBe(`“${'x'.repeat(39)}…”`); // 39+省略号=40，与实现契约一致
  });

  it('URL 类工具只显示域名', () => {
    expect(formatToolLabel('web-fetch', { url: 'https://docs.tavily.com/a/b?q=1' })).toBe('docs.tavily.com');
    expect(formatToolLabel('file-download', { url: '不是URL' })).toBe('不是URL');
  });

  it('web-crawl 附模式；web-render 默认 text 不赘述', () => {
    expect(formatToolLabel('web-crawl', { url: 'http://a.test', mode: 'map' })).toBe('a.test map');
    expect(formatToolLabel('web-render', { url: 'http://a.test' })).toBe('a.test');
    expect(formatToolLabel('web-render', { url: 'http://a.test', mode: 'screenshot' })).toBe('a.test screenshot');
  });

  it('shell 只显示首行命令', () => {
    expect(formatToolLabel('shell', { command: 'ls -la\necho hi' })).toBe('“ls -la”');
  });

  it('todo-write 报条数；list-dir 缺省显示 .', () => {
    expect(formatToolLabel('todo-write', { todos: [1, 2, 3] })).toBe('3 项');
    expect(formatToolLabel('list-dir', {})).toBe('.');
  });

  it('未知工具回退到第一个字符串参数；无可显示参数则为空', () => {
    expect(formatToolLabel('mystery', { foo: 'bar' })).toBe('bar');
    expect(formatToolLabel('mystery', { n: 1 })).toBe('');
  });
});

describe('createTurnViewer 两流协调', () => {
  it('每条播报前调用 preBreak（stdout 开着时先收尾）', () => {
    let breaks = 0;
    const viewer = createTurnViewer(() => { breaks += 1; });
    viewer.onEvent({ type: 'llm-done', turn: 1, ms: 5, toolCallCount: 0 });
    viewer.note('压缩说明');
    viewer.finish({ text: '', turns: 1, finishReason: 'stop', toolCallsCount: 0 }, 5);
    expect(breaks).toBe(3);
  });
});

describe('summaryLine（收尾总结行）', () => {
  const base: Omit<AgentRunResult, 'finishReason'> = {
    text: '', turns: 3, toolCallsCount: 5,
    usage: { promptTokens: 24000, completionTokens: 856, totalTokens: 24856 },
  };

  it('收敛：✓ 完成 + 轮次/工具/用时/token', () => {
    const line = summaryLine({ ...base, finishReason: 'stop' } as AgentRunResult, 45200);
    expect(line).toContain('✓ 完成');
    expect(line).toContain('3 轮 · 5 次工具 · 45.2s');
    expect(line).toContain('↑24.0k ↓856');
  });

  it('轮次上限：⚠ 黄标文案', () => {
    expect(summaryLine({ ...base, finishReason: 'max_turns' } as AgentRunResult, 1000)).toContain('⚠ 轮次上限');
  });

  it('失败：✗ 并带错误摘要', () => {
    const line = summaryLine({ ...base, finishReason: 'error', error: '连接超时' } as AgentRunResult, 300);
    expect(line).toContain('✗ 失败');
    expect(line).toContain('连接超时');
  });
});
