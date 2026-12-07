/**
 * todo-write-tool.ts —— 模型自己的任务清单
 *
 * 多步骤任务里跟踪进度、防重复防遗漏。语义是整表覆盖：每次提交完整清单，旧状态
 * 整体替换。不做增量打补丁，因为补丁要对着旧清单的行号与措辞定位，上下文一旦被
 * 压缩或续跑就错位；整张表最笨也最不会错。
 *
 * 实例只存最新一份；落盘由运行记账带到历史目录的侧车里，不变式是文件存在等价于
 * 清单非空。续跑时装配层经 TodoStore 接口把清单灌回内存——识别该接口用结构判断
 * 而非 instanceof，装配层因此不必依赖具体类。
 */
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { parseToolArgs } from '../support/tool-args.js';

export type TodoStatus = 'pending' | 'in_progress' | 'done';
export interface TodoItem {
  readonly content: string;
  readonly status: TodoStatus;
}

export const todoWriteParameters = z.object({
  todos: z.array(z.object({
    content: z.string().min(1).describe('事项内容'),
    status: z.enum(['pending', 'in_progress', 'done']).describe('状态'),
  })).describe('完整任务清单；每次提交完整列表，覆盖旧清单'),
});

export type TodoWriteArgs = z.infer<typeof todoWriteParameters>;

/** todo 工具对外暴露的状态接口（去耦合具体类，装配层只依赖它）。 */
export interface TodoStore {
  getTodos(): readonly TodoItem[];
  restore(todos: readonly TodoItem[]): void;
}

/** 按 name + 结构识别 todo 工具，替代 instanceof。 */
export function isTodoStore(tool: Tool): tool is Tool & TodoStore {
  return tool.name === 'todo-write' && 'getTodos' in tool && 'restore' in tool;
}

export class TodoWriteTool implements Tool {
  readonly name = 'todo-write';
  readonly description =
    '维护当前任务清单，用于多步骤任务跟踪进度、避免重复或遗漏。每次提交完整列表，覆盖旧清单。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(todoWriteParameters);

  private todos: readonly TodoItem[] = [];

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(todoWriteParameters, args);
    if (!parsed.ok) {return parsed;}
    this.todos = parsed.data.todos;
    return { ok: true, data: formatTodos(this.todos) };
  }

  getTodos(): readonly TodoItem[] {
    return this.todos;
  }

  restore(todos: readonly TodoItem[]): void {
    this.todos = todos;
  }
}

function formatTodos(todos: readonly TodoItem[]): string {
  if (todos.length === 0) {
    return '（清单为空）';
  }
  const marks: Record<TodoStatus, string> = { pending: '[ ]', in_progress: '[>]', done: '[x]' };
  return todos.map((item, index) => `${marks[item.status]} ${index + 1}. ${item.content}`).join('\n');
}
