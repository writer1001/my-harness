import { describe, expect, it } from 'vitest';
import { ShellTool } from '../src/implementations/tools/agent/shell/index.js';
import type { CommandExecutor, CommandResult } from '../src/implementations/tools/agent/shell/executor.js';

const executor: CommandExecutor = {
  async execute(command: string): Promise<CommandResult> {
    return { exitCode: 0, stdout: `执行了:${command}`, stderr: '', timedOut: false };
  },
};

describe('ShellTool', () => {
  it('执行命令并格式化结果', async () => {
    const tool = new ShellTool({ executor, defaultCwd: '/fake' });
    const result = await tool.execute({ command: 'ls' }, { sessionId: 's' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('exit code: 0');
      expect(result.data).toContain('执行了:ls');
    }
  });

  it('空 command 被参数校验拒绝', async () => {
    const tool = new ShellTool({ executor, defaultCwd: '/fake' });
    const result = await tool.execute({ command: '' }, { sessionId: 's' });
    expect(result.ok).toBe(false);
  });

  it('超时上限收紧到 60s：超过即被参数校验拒绝（回归：挂死代理白等 6 分钟）', async () => {
    const tool = new ShellTool({ executor, defaultCwd: '/fake' });
    expect((await tool.execute({ command: 'x', timeout_ms: 60_000 }, { sessionId: 's' })).ok).toBe(true);
    expect((await tool.execute({ command: 'x', timeout_ms: 61_000 }, { sessionId: 's' })).ok).toBe(false);
    expect(tool.timeoutMs).toBe(90_000); // 契约截止只比参数上限多留强杀与回喂余量
  });

  it('curl 撞上代理不可达：回执追加 --noproxy 直连排查提示', async () => {
    const saved = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
    const failing: CommandExecutor = {
      async execute(): Promise<CommandResult> {
        return { exitCode: 7, stdout: '', stderr: 'curl: (7) Failed to connect to 127.0.0.1 port 9', timedOut: false };
      },
    };
    try {
      const tool = new ShellTool({ executor: failing, defaultCwd: '/fake' });
      const result = await tool.execute({ command: 'curl https://example.test' }, { sessionId: 's' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.data).toContain("--noproxy '*'");
        expect(result.data).toContain('http://127.0.0.1:9');
      }
    } finally {
      if (saved === undefined) {delete process.env.HTTPS_PROXY;} else {process.env.HTTPS_PROXY = saved;}
    }
  });
});
