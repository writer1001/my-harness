import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/cli/parse-args.js';

describe('parseArgs', () => {
  it('无参数进交互', () => {
    expect(parseArgs([])).toEqual({ type: 'repl' });
  });

  it('help 优先级最高', () => {
    expect(parseArgs(['--help'])).toEqual({ type: 'help' });
    expect(parseArgs(['prompt', 'x', '--help'])).toEqual({ type: 'help' });
  });

  it('prompt 连接剩余位置参数为文本', () => {
    expect(parseArgs(['prompt', 'hello', 'world'])).toEqual({ type: 'prompt', text: 'hello world' });
  });

  it('prompt 缺内容报错', () => {
    expect(parseArgs(['prompt'])).toEqual({
      type: 'error',
      message: expect.stringContaining('缺少任务内容'),
    });
  });

  it('trace 分支', () => {
    expect(parseArgs(['trace'])).toEqual({ type: 'trace', action: 'list' });
    expect(parseArgs(['trace', 'abc'])).toEqual({ type: 'trace', action: 'show', target: 'abc' });
  });

  it('continue 需要会话 ID', () => {
    expect(parseArgs(['continue'])).toEqual({
      type: 'error',
      message: expect.stringContaining('会话 ID'),
    });
    expect(parseArgs(['continue', 'id1'])).toEqual({ type: 'continue', sessionId: 'id1' });
  });

  it('收集 profile 与 outputdir 选项', () => {
    expect(parseArgs(['--profile', 'spider'])).toEqual({ type: 'repl', profile: 'spider' });
    expect(parseArgs(['prompt', 'x', '--outputdir', 'out'])).toEqual({
      type: 'prompt',
      text: 'x',
      outputDir: 'out',
    });
  });

  it('未知选项报错', () => {
    expect(parseArgs(['--nope'])).toEqual({
      type: 'error',
      message: expect.stringContaining('未知选项'),
    });
  });
});
