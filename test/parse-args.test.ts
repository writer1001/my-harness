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

  it('bench 形态：Runner 固定六参与宽松顺序都认', () => {
    expect(parseArgs(['--baseurl', 'https://b.example/model/v1', '--key', 'sk-tmp', 'prompt', '题面']))
      .toEqual({ type: 'bench', baseUrl: 'https://b.example/model/v1', key: 'sk-tmp', text: '题面' });
    expect(parseArgs(['prompt', '写一个文件', '--baseurl=https://b/v1', '--key=sk-t']))
      .toEqual({ type: 'bench', baseUrl: 'https://b/v1', key: 'sk-t', text: '写一个文件' });
  });

  it('题目原文永不作为选项解释（题面可以以 -- 开头，也可以含裸词）', () => {
    // Runner 原样保留引号内的空格、引号与换行：这类文本过去会被当成未知选项，整题报错。
    expect(parseArgs(['--baseurl', 'b', '--key', 'k', 'prompt', '-- 先把 -- 号后面的数字加总']))
      .toEqual({ type: 'bench', baseUrl: 'b', key: 'k', text: '-- 先把 -- 号后面的数字加总' });
    // 题面里出现与选项同形的文本（双引号、--config 字样）也必须原样保留。
    expect(parseArgs(['--baseurl', 'b', '--key', 'k', 'prompt', '答案里含 "引号" 与 --config 字样']))
      .toEqual({ type: 'bench', baseUrl: 'b', key: 'k', text: '答案里含 "引号" 与 --config 字样' });
  });

  it('题面忘记整段引号时报错，而不是只取第一段照跑', () => {
    expect(parseArgs(['--baseurl', 'b', '--key', 'k', 'prompt', '求', '两数之和']))
      .toEqual({ type: 'error', message: expect.stringContaining('整段引号') });
  });

  it('bench 参数残缺当场拒绝（半套参数会把评测题烧成本地 key 的日常任务）', () => {
    expect(parseArgs(['--baseurl', 'https://b/v1', 'prompt', 'x']))
      .toEqual({ type: 'error', message: expect.stringContaining('--key') });
    expect(parseArgs(['--key', 'sk', 'prompt', 'x']))
      .toEqual({ type: 'error', message: expect.stringContaining('--baseurl') });
    expect(parseArgs(['--baseurl', 'https://b/v1', '--key', 'k', 'trace']))
      .toEqual({ type: 'error', message: expect.stringContaining('prompt') });
    expect(parseArgs(['--baseurl', 'https://b/v1', '--key', 'k', 'prompt', '   ']))
      .toEqual({ type: 'error', message: expect.stringContaining('题目') });
    expect(parseArgs(['--baseurl', 'b', '--key', 'k', '--outputdir', 'o', 'prompt', '题面']))
      .toEqual({ type: 'bench', baseUrl: 'b', key: 'k', text: '题面' }); // 轨迹落点是契约，此形态下有意无视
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
    expect(parseArgs(['trace', 'abc', 'def'])).toEqual({
      type: 'error', message: expect.stringContaining('一个目标'),
    });
  });

  it('trace rename / remove 子动作', () => {
    expect(parseArgs(['trace', 'rename', '会话标题', '新名']))
      .toEqual({ type: 'trace', action: 'rename', target: '会话标题', newTitle: '新名' });
    expect(parseArgs(['trace', 'rename', 'x'])).toEqual({
      type: 'error', message: expect.stringContaining('rename'),
    });
    expect(parseArgs(['trace', 'rename', 'a', 'b', 'c'])).toEqual({
      type: 'error', message: expect.stringContaining('一个参数'),
    });
    expect(parseArgs(['trace', 'remove', 'a', 'b']))
      .toEqual({ type: 'trace', action: 'remove', targets: ['a', 'b'] });
    expect(parseArgs(['trace', 'remove'])).toEqual({
      type: 'error', message: expect.stringContaining('至少一个'),
    });
  });

  it('trace 子命令携带 --outputdir', () => {
    expect(parseArgs(['trace', 'remove', 'x', '--outputdir', 'out']))
      .toEqual({ type: 'trace', action: 'remove', targets: ['x'], outputDir: 'out' });
  });

  it('cache 子命令：只认 stat/clear', () => {
    expect(parseArgs(['cache', 'stat'])).toEqual({ type: 'cache', action: 'stat' });
    expect(parseArgs(['cache', 'clear']))
      .toEqual({ type: 'cache', action: 'clear' });
    expect(parseArgs(['cache'])).toEqual({ type: 'error', message: expect.stringContaining('stat / clear') });
    expect(parseArgs(['cache', 'purge'])).toEqual({ type: 'error', message: expect.stringContaining('stat / clear') });
  });

  it('preview 子命令：缺省流式，block 一次性', () => {
    expect(parseArgs(['preview'])).toEqual({ type: 'preview', mode: 'stream' });
    expect(parseArgs(['preview', 'block'])).toEqual({ type: 'preview', mode: 'block' });
    expect(parseArgs(['preview', 'wat'])).toEqual({ type: 'error', message: expect.stringContaining('block') });
  });

  it('panel 子命令与 --port', () => {
    expect(parseArgs(['panel'])).toEqual({ type: 'panel' });
    expect(parseArgs(['panel', '--port', '8080'])).toEqual({ type: 'panel', port: 8080 });
    expect(parseArgs(['panel', '--port=99'])).toEqual({ type: 'panel', port: 99 });
    expect(parseArgs(['panel', 'extra'])).toEqual({ type: 'error', message: expect.stringContaining('位置参数') });
    expect(parseArgs(['panel', '--port', 'abc'])).toEqual({ type: 'error', message: expect.stringContaining('--port') });
    expect(parseArgs(['panel', '--port', '70000'])).toEqual({ type: 'error', message: expect.stringContaining('1-65535') });
  });

  it('prune 子命令：缺省预览，旗标与 --keep-days 两种写法', () => {
    expect(parseArgs(['prune'])).toEqual({ type: 'prune', apply: false, orphans: false });
    expect(parseArgs(['prune', '--apply'])).toEqual({ type: 'prune', apply: true, orphans: false });
    expect(parseArgs(['prune', '--orphans', '--apply'])).toEqual({ type: 'prune', apply: true, orphans: true });
    expect(parseArgs(['prune', '--keep-days', '7'])).toEqual({ type: 'prune', apply: false, orphans: false, keepDays: 7 });
    expect(parseArgs(['prune', '--keep-days=0'])).toEqual({ type: 'prune', apply: false, orphans: false, keepDays: 0 });
    expect(parseArgs(['prune', '--outputdir', 't'])).toEqual({ type: 'prune', apply: false, orphans: false, outputDir: 't' });
    expect(parseArgs(['prune', '--keep-days', '-3'])).toEqual({ type: 'error', message: expect.stringContaining('--keep-days') });
    expect(parseArgs(['prune', '--keep-days', 'x'])).toEqual({ type: 'error', message: expect.stringContaining('--keep-days') });
    expect(parseArgs(['prune', 'extra'])).toEqual({ type: 'error', message: expect.stringContaining('位置参数') });
    // prune 旗标误用于别的子命令：报错而非静默忽略
    expect(parseArgs(['trace', '--apply'])).toEqual({ type: 'error', message: expect.stringContaining('只对 prune') });
    expect(parseArgs(['prompt', 'hi', '--orphans'])).toEqual({ type: 'error', message: expect.stringContaining('只对 prune') });
  });

  it('doctor 子命令：只接 --config，多余位置参数与误用旗标都报错', () => {
    expect(parseArgs(['doctor'])).toEqual({ type: 'doctor' });
    expect(parseArgs(['doctor', '--config', 'c.json'])).toEqual({ type: 'doctor', configPath: 'c.json' });
    expect(parseArgs(['doctor', '--config=c.json'])).toEqual({ type: 'doctor', configPath: 'c.json' });
    expect(parseArgs(['--config', 'c.json', 'doctor'])).toEqual({ type: 'doctor', configPath: 'c.json' });
    expect(parseArgs(['doctor', 'extra'])).toEqual({ type: 'error', message: expect.stringContaining('doctor 不接受位置参数') });
    expect(parseArgs(['doctor', '--apply'])).toEqual({ type: 'error', message: expect.stringContaining('只对 prune') });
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
