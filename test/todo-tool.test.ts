import { describe, expect, it } from 'vitest';
import { TodoWriteTool } from '../src/implementations/tools/agent/todo-write-tool.js';

describe('TodoWriteTool', () => {
  it('execute 覆盖清单并可读回', async () => {
    const tool = new TodoWriteTool();
    const result = await tool.execute(
      { todos: [{ content: '事项A', status: 'pending' }] },
      { sessionId: 's' },
    );
    expect(result.ok).toBe(true);
    expect(tool.getTodos()).toEqual([{ content: '事项A', status: 'pending' }]);
  });

  it('restore 恢复清单', () => {
    const tool = new TodoWriteTool();
    tool.restore([{ content: '事项B', status: 'done' }]);
    expect(tool.getTodos()).toEqual([{ content: '事项B', status: 'done' }]);
  });
});
