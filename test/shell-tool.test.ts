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
});
