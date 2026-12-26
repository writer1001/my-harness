import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../../src/core/agent-loop/index.js';
import { compactSession } from '../../src/core/agent-loop/index.js';
import { buildAssistantMessage, buildToolCall, ScriptedLLMProvider } from '../../src/implementations/llm/index.js';
import { createMessage, Session } from '../../src/implementations/session/index.js';
import type { JSONSchema, Tool, ToolResult } from '../../src/types/index.js';

class EchoTool implements Tool {
  readonly name = 'echo';
  readonly description = '回显文本';
  readonly parameters: JSONSchema = {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  };
  async execute(args: unknown): Promise<ToolResult> {
    const value = typeof args === 'object' && args !== null && 'text' in args
      ? String((args as Record<string, unknown>).text ?? '')
      : '';
    return { ok: true, data: value };
  }
}

/** 测试辅助：取 AgentLoop 内部的会话，用于断言熔断回执进了窗口。 */
function agentSessionOf(agent: AgentLoop) {
  return (agent as unknown as { session: Session }).session.getHistory();
}

describe('AgentLoop（脚本驱动 LLM）', () => {
  it('无工具调用直接收敛', async () => {
    const provider = new ScriptedLLMProvider('mock', [buildAssistantMessage('答案')]);
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: provider, session: new Session(), maxTurns: 10 });
    const result = await agent.run('问题');
    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('答案');
    expect(result.toolCallsCount).toBe(0);
  });

  it('一轮工具调用后收敛并计数', async () => {
    const provider = new ScriptedLLMProvider('mock', [
      buildAssistantMessage('', [buildToolCall('echo', { text: 'hi' })]),
      buildAssistantMessage('完成'),
    ]);
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: provider, session: new Session(), tools: [new EchoTool()], maxTurns: 10 });
    const result = await agent.run('做');
    expect(result.finishReason).toBe('stop');
    expect(result.toolCallsCount).toBe(1);
  });

  it('同一调用连续返回相同结果时熔断，不重复执行（回归：命令重试循环）', async () => {
    let calls = 0;
    const counting: Tool = {
      ...new EchoTool(),
      async execute(args: unknown): Promise<ToolResult> {
        calls += 1;
        return { ok: true, data: 'done' };
      },
    };
    const provider = new ScriptedLLMProvider('mock', [
      buildAssistantMessage('', [buildToolCall('echo', { text: 'loop' })]),
    ]);
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: provider, session: new Session(), tools: [counting], maxTurns: 8 });
    const result = await agent.run('循环');
    // 前 3 次真执行，之后被熔断；熔断回执进入窗口，模型脚本耗尽后按最后一条收场。
    expect(calls).toBe(3);
    expect(result.finishReason).toBe('max_turns');
    const history = agentSessionOf(agent);
    expect(history?.some((m) => m.role === 'tool' && JSON.stringify(m.content).includes('已连续返回相同结果'))).toBe(true);
  });

  it('脚本耗尽后重复最后一条，达到轮次上限', async () => {
    const provider = new ScriptedLLMProvider('mock', [
      buildAssistantMessage('', [buildToolCall('echo', { text: 'loop' })]),
    ]);
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm: provider, session: new Session(), tools: [new EchoTool()], maxTurns: 3 });
    const result = await agent.run('循环');
    expect(result.finishReason).toBe('max_turns');
    expect(result.toolCallsCount).toBe(3);
  });
});

describe('compactSession（上下文压缩）', () => {
  it('超阈值时把较早消息压缩为 system 摘要', async () => {
    const session = new Session();
    for (let i = 0; i < 5; i += 1) {
      session.append(createMessage({ role: 'user', content: `消息 ${i}` }));
    }
    const llm = new ScriptedLLMProvider('mock', [buildAssistantMessage('这是摘要')]);

    const result = await compactSession(session, llm, { enabled: true, maxMessages: 3, keepRecent: 1 });
    expect(result.changed).toBe(true);
    expect(session.size).toBe(2);
    expect(session.getHistory()[0]?.role).toBe('system');
  });

  it('字符预算触发：消息条数少但正文巨大时也压缩（fold 折叠不到的场景）', async () => {
    const session = new Session();
    session.append(createMessage({ role: 'user', content: '长文'.repeat(500) })); // 条数远低于阈值
    session.append(createMessage({ role: 'user', content: '另一段' }));
    const llm = new ScriptedLLMProvider('mock', [buildAssistantMessage('摘要')]);
    const result = await compactSession(session, llm, { enabled: true, maxMessages: 100, maxChars: 500, keepRecent: 1 });
    expect(result.changed).toBe(true);
  });

  it('字符阈值省略时只看条数（旧行为）', async () => {
    const session = new Session();
    session.append(createMessage({ role: 'user', content: '长文'.repeat(500) }));
    const llm = new ScriptedLLMProvider('mock', [buildAssistantMessage('摘要')]);
    const result = await compactSession(session, llm, { enabled: true, maxMessages: 100, keepRecent: 1 });
    expect(result.changed).toBe(false);
  });

  it('未超阈值时不压缩', async () => {
    const session = new Session();
    session.append(createMessage({ role: 'user', content: '你好' }));
    const llm = new ScriptedLLMProvider('mock', [buildAssistantMessage('摘要')]);
    const result = await compactSession(session, llm, { enabled: true, maxMessages: 10, keepRecent: 2 });
    expect(result.changed).toBe(false);
    expect(session.size).toBe(1);
  });
});
