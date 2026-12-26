/**
 * bench-trace.test.ts —— 平台轨迹导出与产物盘点的单元钉
 *
 * 平台逐行校验轨迹（任一行不合法即 output_error），所以"行形状"的纪律必须单测锁死：
 * seq 连续、role 合法、无数组字段、调用-结果合并、system 不进、空历史兜底。
 * 产物盘点锁的是"该出现的出现、不该出现的一个都不出现"（内部状态泄给平台比漏一个产物更糟）。
 */
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { exportTraceLines, flattenValue, clip } from '../../src/bench/trace-export.js';
import { pickAnswer } from '../../src/bench/run-bench.js';
import { SUBMIT_CAPS, MAX_TRACE_BYTES } from '../../src/bench/contract.js';
import { collectOutputs, snapshotFiles, writtenPaths } from '../../src/bench/outputs.js';
import { redact, secretValues } from '../../src/bench/redact.js';
import { createAssistantMessage, createToolMessage, createUserMessage } from '../../src/core/agent-loop/messages.js';
import { createSystemMessage } from '../../src/implementations/session/index.js';

/** 深度遍历，找出任何数组值（平台硬规则：行内不得有内嵌数组）。 */
function hasArray(value: unknown): boolean {
  if (Array.isArray(value)) {return true;}
  if (value !== null && typeof value === 'object') {return Object.values(value).some(hasArray);}
  return false;
}

describe('exportTraceLines', () => {
  it('工具行时间取结果消息，不取调用它的助手消息', () => {
    const call = { ...createAssistantMessage('', [{ id: 'clock', name: 'x', arguments: {} }]), createdAt: 1000 };
    const result = { ...createToolMessage('clock', 'ok', false), createdAt: 1420 };
    expect(exportTraceLines([call, result], 'q').map((row) => row.time)).toEqual([1000, 1420]);
  });
  const call = createAssistantMessage('', [{ id: 'c1', name: 'file-write', arguments: { filename: 'answer.txt', tags: ['a', 'b'] } }]);
  const history = [
    createSystemMessage('系统提示不应出现在平台轨迹'),
    createUserMessage('求 19 与 23 的和，写入 answer.txt。'),
    call,
    createToolMessage('c1', 'Wrote 2 characters to answer.txt', false),
    createAssistantMessage('和是 42，已写入 answer.txt。'),
  ];

  it('seq 从 0 连续、role 全合法、system 被剔除', () => {
    const lines = exportTraceLines(history, '题');
    expect(lines.map((l) => l.seq)).toEqual([0, 1, 2, 3]);
    expect(lines.map((l) => l.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    for (const line of lines) {
      expect(['user', 'assistant', 'tool']).toContain(line.role);
      expect(typeof line.time).toBe('number');
      expect(typeof line.turn).toBe('number');
    }
  });

  it('调用与结果合并成 tool 行；arguments 里的数组摊平成字符串；行内无数组', () => {
    const lines = exportTraceLines(history, '题');
    const toolLine = lines[2];
    expect(toolLine?.role).toBe('tool');
    if (toolLine?.role === 'tool') {
      expect(toolLine.name).toBe('file-write');
      expect(toolLine.result).toBe('Wrote 2 characters to answer.txt');
      expect(typeof toolLine.arguments['tags']).toBe('string');
    }
    for (const line of lines) {expect(hasArray(line), JSON.stringify(line)).toBe(false);}
  });

  it('arguments 里的长字符串同样受限（回归：file-write 的 content 会把单行撑到几 MB）', () => {
    const writeCall = createAssistantMessage('', [{
      id: 'c9', name: 'file-write',
      arguments: { filename: 'report.md', content: '长'.repeat(9000), tags: ['x'.repeat(300)] },
    }]);
    const rows = exportTraceLines([createUserMessage('q'), writeCall, createToolMessage('c9', 'ok', false)], 'q',
      (t) => t, { resultChars: 200, argChars: 120 });
    const row = rows.find((line) => line.role === 'tool');
    expect(row?.role).toBe('tool');
    if (row?.role !== 'tool') {throw new Error('missing tool row');}
    const content = row.arguments['content'];
    const tags = row.arguments['tags'];
    expect(typeof content).toBe('string');
    expect(Array.from(String(content)).length).toBeLessThanOrEqual(120);
    expect(String(content)).toContain('原始长度 9000 字符');
    expect(String(tags)).toContain('原始长度 300 字符'); // 数组摊平后仍走同一把尺
    expect(JSON.stringify(rows).length).toBeLessThan(2_000);
  });

  it('缺省档位的上限来自契约常量，不在测试里重抄数字', () => {
    const fat = createToolMessage('c1', '字'.repeat(50_000), false);
    const rows = exportTraceLines([createAssistantMessage('', [{ id: 'c1', name: 'x', arguments: {} }]), fat], 'q');
    const row = rows.find((line) => line.role === 'tool');
    expect(row?.role).toBe('tool');
    if (row?.role === 'tool') {expect(Array.from(row.result).length).toBeLessThanOrEqual(SUBMIT_CAPS.resultChars);}
    expect(MAX_TRACE_BYTES).toBeGreaterThan(0);
    // clip 的贴边与越边：恰好等于上限原样返回；越界才加标注，且总长仍不超过上限。
    expect(clip('字'.repeat(10), 10, '结果已截断，原始长度')).toBe('字'.repeat(10));
    const clipped = clip('字'.repeat(4_001), SUBMIT_CAPS.resultChars, '结果已截断，原始长度');
    expect(clipped).toContain('原始长度 4001 字符');
    expect(Array.from(clipped).length).toBeLessThanOrEqual(SUBMIT_CAPS.resultChars);
    expect(clip('字'.repeat(11), 0, '结果已截断，原始长度')).toContain('内容未提交');
    expect(clip('', 0, '结果已截断，原始长度')).toBe('');          // 本来就没内容，不编造截断事实
  });

  it('turn 按 user 消息递增', () => {
    const twoTurns = [
      createUserMessage('第一题'),
      createAssistantMessage('答一'),
      createUserMessage('第二题'),
      createAssistantMessage('答二'),
    ];
    expect(exportTraceLines(twoTurns, '题').map((l) => l.turn)).toEqual([1, 1, 2, 2]);
  });

  it('孤儿调用不编 tool 行（宁缺毋谎）；空历史兜底一条 user', () => {
    const orphan = [
      createUserMessage('q'),
      createAssistantMessage('我先调个东西', [{ id: 'missing', name: 'ghost', arguments: {} }]),
    ];
    expect(exportTraceLines(orphan, 'q').every((l) => l.role !== 'tool')).toBe(true);
    const empty = exportTraceLines([], '只有题面');
    expect(empty).toHaveLength(1);
    const first = empty[0];
    expect(first?.role).toBe('user');
    if (first?.role === 'user') {expect(first.content).toBe('只有题面');}
  });

  it('单条工具结果至多 4000 字符，并报告原始长度；缺用量不伪造', () => {
    const rows = exportTraceLines([call, createToolMessage('c1', '字'.repeat(5001), false)], 'q');
    const row = rows[1];
    expect(row?.role).toBe('tool');
    if (row?.role !== 'tool') {throw new Error('missing tool row');}
    expect(row.result).toHaveLength(4000);
    expect(row.result).toContain('原始长度 5001 字符');
    // 交卷体的字段严格限定在平台文档里出现的那些：逐行受校的文件里多一个未验证的键就是风险。
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(['content', 'role', 'seq', 'time', 'turn']);
    expect(rows.some((line) => 'usage' in line)).toBe(false);
  });

  it('flattenValue 对嵌套数组也摊平', () => {
    const flat = flattenValue({ a: [1, [2]], b: { c: ['x'] } }) as Record<string, unknown>;
    expect(typeof flat['a']).toBe('string');
    const b = flat['b'] as Record<string, unknown>;
    expect(typeof b['c']).toBe('string');
  });
});

describe('redact', () => {
  it('短串也替换、空值剔除、去重', () => {
    expect(secretValues(['ab', '', undefined, 'key-long', 'key-long'])).toEqual(['key-long', 'ab']);
  });
  it('全文替换所有出现位置', () => {
    expect(redact('a key-long b key-long', ['key-long'])).toBe('a [REDACTED] b [REDACTED]');
  });
});

describe('collectOutputs', () => {
  const dirs: string[] = [];
  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'myharness-bench-'));
    dirs.push(dir);
    return dir;
  }
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('评测只收成功写入的产物或题面点名文件，不收未点名草稿', async () => {
    const workdir = await tempDir();
    const before = await snapshotFiles(workdir);
    for (const name of ['report.md', 'wanted.txt', 'draft.html', 'failed.md']) {
      await writeFile(join(workdir, name), 'sample');
    }
    const paths = writtenPaths([
      createAssistantMessage('', [
        { id: '1', name: 'file-write', arguments: { filename: './report.md' } },
        { id: '2', name: 'file-edit', arguments: { filename: 'failed.md' } },
      ]),
      createToolMessage('1', 'ok', false), createToolMessage('2', 'no', true),
    ]);
    const { outputs } = await collectOutputs(workdir, before, [], '提交 wanted.txt。', paths);
    expect(outputs.map((row) => row.path)).toEqual(['wanted.txt', 'report.md']);
  });

  it('新增/改动收，未动与内部状态一律不收；简介非空且过脱敏', async () => {
    const workdir = await tempDir();
    await writeFile(join(workdir, 'old.txt'), 'old content\n', 'utf8');
    const before = await snapshotFiles(workdir);

    // 本轮新增（文本 / 二进制 / 嵌套目录）+ 只改 mtime 的旧文件 + 框架内部产物。
    await writeFile(join(workdir, 'answer.txt'), 'key-secret-9 的引用：结果是 42\n', 'utf8');
    await writeFile(join(workdir, 'clip.mp4'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));
    await mkdir(join(workdir, 'reports'), { recursive: true });
    await writeFile(join(workdir, 'reports', 'summary.md'), '# 汇总报告\n', 'utf8');
    await mkdir(join(workdir, 'traces'), { recursive: true });
    await writeFile(join(workdir, 'traces', 'session_1.jsonl'), '{}\n', 'utf8');
    const oldPath = join(workdir, 'old.txt');
    const stamp = new Date(Date.now() + 1000);
    await utimes(oldPath, stamp, stamp);

    const { outputs } = await collectOutputs(workdir, before, ['key-secret-9']);
    const paths = outputs.map((o) => o.path);
    expect(paths).toContain('answer.txt');
    expect(paths).toContain('clip.mp4');
    expect(paths).toContain('reports/summary.md');
    expect(paths).toContain('old.txt');
    expect(paths.some((p) => p.startsWith('traces'))).toBe(false);
    for (const o of outputs) {
      expect(o.content.trim()).not.toBe('');
      expect(o.content).not.toContain('key-secret-9');
    }
    const answer = outputs.find((o) => o.path === 'answer.txt');
    // 简介取自首行——敏感值就在首行，两个断言同时成立才证明"取样"与"脱敏"没互相削弱。
    expect(answer?.content).toContain('[REDACTED]');
    expect(answer?.content).not.toContain('key-secret-9');
    const clip = outputs.find((o) => o.path === 'clip.mp4');
    expect(clip?.content).toContain('二进制');
  });

  it('manifest 与 hb-trace 自身不进清单', async () => {
    const workdir = await tempDir();
    const before = await snapshotFiles(workdir);
    await writeFile(join(workdir, 'hb-trace.jsonl'), '{"seq":0}\n', 'utf8');
    await mkdir(join(workdir, 'output'), { recursive: true });
    await writeFile(join(workdir, 'output', 'manifest.jsonl'), '{"url":"x"}\n', 'utf8');
    await mkdir(join(workdir, '.cache', 'web'), { recursive: true });
    await writeFile(join(workdir, '.cache', 'web', 'entry.json'), '{}', 'utf8');
    expect(await collectOutputs(workdir, before, [])).toEqual({ outputs: [], omitted: 0 });
  });

  it('空文件的简介仍非空（简介空白是平台违规项）', async () => {
    const workdir = await tempDir();
    const before = await snapshotFiles(workdir);
    await writeFile(join(workdir, 'empty.txt'), '', 'utf8');
    const { outputs } = await collectOutputs(workdir, before, []);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.content.trim()).not.toBe('');
    expect(outputs[0]?.content).toContain('空文件');
  });

  it('题目点名的文件优先于更新的中间产物', async () => {
    const workdir = await tempDir();
    const before = await snapshotFiles(workdir);
    await writeFile(join(workdir, 'answer.txt'), '42\n', 'utf8');
    await writeFile(join(workdir, 'draft-9.txt'), '后写的草稿\n', 'utf8');
    await utimes(join(workdir, 'draft-9.txt'), 9000, 9000);
    await utimes(join(workdir, 'answer.txt'), 1000, 1000);
    const { outputs } = await collectOutputs(workdir, before, [], '把结果写入 answer.txt');
    expect(outputs.map((o) => o.path)).toEqual(['answer.txt', 'draft-9.txt']);
  });

  it('只提交最新 30 项，并计数', async () => {
    const workdir = await tempDir();
    const before = await snapshotFiles(workdir);
    for (let i = 0; i < 32; i += 1) {
      const file = join(workdir, `f-${i}.txt`);
      await writeFile(file, 'x');
      await utimes(file, 1000 + i, 1000 + i);
    }
    const { outputs, omitted } = await collectOutputs(workdir, before, []);
    expect(outputs).toHaveLength(30);
    expect(outputs[0]?.path).toBe('f-31.txt');
    expect(outputs.at(-1)?.path).toBe('f-2.txt');
    expect(omitted).toBe(2);
  });

  it('符号链接不进清单（可读性不可保证）', async () => {
    const workdir = await tempDir();
    const before = await snapshotFiles(workdir);
    await writeFile(join(workdir, 'real.txt'), 'x\n', 'utf8');
    await symlink(join(workdir, 'real.txt'), join(workdir, 'link.txt'));
    expect((await collectOutputs(workdir, before, [])).outputs.map((o) => o.path)).toEqual(['real.txt']);
  });
});

describe('pickAnswer', () => {
  const intent = createAssistantMessage('现在我来把结果写入 answer.txt。', [{ id: 'c1', name: 'file-write', arguments: {} }]);
  const final = createAssistantMessage('和是 42，已写入 answer.txt。');

  it('正常收敛直接用本轮文本', () => {
    const stop = { text: '本轮结论', turns: 2, finishReason: 'stop', toolCallsCount: 1 } as const;
    expect(pickAnswer(stop, [final])).toBe('本轮结论');
  });

  it('预算到点时不得把带工具调用的意图句当最终答案（回归：交半截话）', () => {
    const cancelled = { text: '', turns: 3, finishReason: 'cancelled', error: '已取消', toolCallsCount: 2 } as const;
    const answer = pickAnswer(cancelled, [final, intent]);
    // 最后一条是意图句时，交出的应当是更早那段真正收束过的结论，而不是半截话。
    expect(answer).toBe('和是 42，已写入 answer.txt。');
    // 只剩意图句时交出去但如实标注，不冒充结论。
    const onlyIntent = pickAnswer(cancelled, [intent]);
    expect(onlyIntent).toContain('非最终结论');
    expect(onlyIntent).toContain('answer.txt');
  });

  it('一句助手话都没有时交失败说明，不交空串', () => {
    const errored = { text: '', turns: 1, finishReason: 'error', error: '端点不可达', toolCallsCount: 0 } as const;
    const answer = pickAnswer(errored, [createUserMessage('q')]);
    expect(answer).toContain('运行未产出答案');
    expect(answer).toContain('端点不可达');
  });

  it('cancelled 且全程只有工具消息：交中止前的资料片段并如实标注（回归：卷面只剩"未产出答案"）', () => {
    const cancelled = { text: '', turns: 7, finishReason: 'cancelled', error: '已取消', toolCallsCount: 10 } as const;
    const lead = createToolMessage('c1', `知乎主页显示赵泠共回答了 21,477 个问题。${'x'.repeat(300)}`, false);
    const answer = pickAnswer(cancelled, [createUserMessage('q'), lead]);
    expect(answer).toContain('资料片段');
    expect(answer).toContain('非最终结论');
    expect(answer).toContain('21,477');
  });

  it('失败回执不当资料：只有错误消息时仍交失败说明', () => {
    const cancelled = { text: '', turns: 7, finishReason: 'cancelled', error: '已取消', toolCallsCount: 10 } as const;
    const err = createToolMessage('c1', 'Tool "web-fetch" failed:HTTP 403 Forbidden。若反复失败，请改用其他方法或直接告知用户。', true);
    const answer = pickAnswer(cancelled, [createUserMessage('q'), err]);
    expect(answer).toContain('运行未产出答案');
  });
});
