import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAndRecord, type BuiltRuntime } from '../../src/app/runtime.js';
import { cleanTitle } from '../../src/app/title.js';
import { truncateToWidth } from '../../src/utils/display.js';
import { AgentLoop } from '../../src/core/agent-loop/index.js';
import { buildAssistantMessage, ScriptedLLMProvider } from '../../src/implementations/llm/index.js';
import { createSystemMessage, Session } from '../../src/implementations/session/index.js';
import { TraceRecorder } from '../../src/trace/recorder.js';
import { readTraceFile } from '../../src/trace/reader.js';
import type { TurnViewer } from '../../src/cli/turn-view.js';

const created: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-autotitle-'));
  created.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const noopViewer: TurnViewer = { onEvent: () => {}, note: () => {}, finish: () => {} };

interface RuntimeOpts {
  readonly dir: string;
  readonly reply: string;
  readonly autoTitle?: boolean;
  readonly newSession?: boolean;
}

function makeRuntime({ dir, reply, autoTitle = true, newSession = true }: RuntimeOpts): BuiltRuntime {
  const llm = new ScriptedLLMProvider('test-model', [buildAssistantMessage(reply)]);
  const session = new Session();
  session.append(createSystemMessage('sys'));
  return {
    agent: new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0, toolResultReserveMs: 0, llm, session, tools: [], maxTurns: 2, modelDefaults: {} }),
    session,
    llm,
    titleLlm: llm,
    summarizeLlm: llm,
    recorder: new TraceRecorder({ outputDir: dir }),
    newSession,
    // 本用例不涉及子代理：留一个空的收尾口以满足 BuiltRuntime 形状。
    settleSubagents: async () => undefined,
    injectContext: async () => undefined,
    autoTitle,
    info: { model: 'test-model', preset: 'spider', tools: [] },
  };
}

async function metasOf(dir: string, sessionId: string) {
  const records = await readTraceFile(join(dir, `${sessionId}.jsonl`));
  return records.filter((r) => r.type === 'meta');
}

describe('新会话命名流（default → auto 覆盖链，落盘为 meta 序列）', () => {
  it('首轮：先写 session_1 默认名，成功后追加 AI 名', async () => {
    const dir = await tempDir();
    const runtime = makeRuntime({ dir, reply: 'B站热门视频抓取完成' });
    const result = await runAndRecord(runtime, '帮我抓B站热门视频', noopViewer);
    expect(result.finishReason).toBe('stop');

    const metas = await metasOf(dir, runtime.session.id);
    expect(metas.map((m) => (m.type === 'meta' && m.kind === 'title' ? m.origin : '?'))).toEqual(['default', 'auto']);
    const [def, auto] = metas as [
      Extract<typeof metas[number], { type: 'meta'; kind: 'title' }>,
      Extract<typeof metas[number], { type: 'meta'; kind: 'title' }>,
    ];
    expect(def?.title).toBe('session_1');
    // Scripted 的标题原料即回答文本本身。
    expect(auto?.title).toBe('B站热门视频抓取完成');
  });

  it('第二轮不再命名（meta 只在首轮写）', async () => {
    const dir = await tempDir();
    const runtime = makeRuntime({ dir, reply: '回答一二' });
    await runAndRecord(runtime, '第一问', noopViewer);
    await runAndRecord(runtime, '第二问', noopViewer);
    const metas = await metasOf(dir, runtime.session.id);
    expect(metas).toHaveLength(2); // default + auto，第二轮零新增
  });

  it('autoTitle=false：只有默认名', async () => {
    const dir = await tempDir();
    const runtime = makeRuntime({ dir, reply: '回答', autoTitle: false });
    await runAndRecord(runtime, '问题', noopViewer);
    const metas = await metasOf(dir, runtime.session.id);
    expect(metas).toHaveLength(1);
    expect(metas[0]).toMatchObject({ title: 'session_1', origin: 'default' });
  });

  it('continue 恢复的会话（newSession=false）：完全不写 meta、不调命名', async () => {
    const dir = await tempDir();
    const runtime = makeRuntime({ dir, reply: '续答', newSession: false });
    await runAndRecord(runtime, '续问', noopViewer);
    expect(await metasOf(dir, runtime.session.id)).toHaveLength(0);
  });

  it('空回答不命名；默认名仍保留（命名失败静默）', async () => {
    const dir = await tempDir();
    const runtime = makeRuntime({ dir, reply: '' });
    await runAndRecord(runtime, '问题', noopViewer);
    const metas = await metasOf(dir, runtime.session.id);
    expect(metas).toHaveLength(1);
    expect(metas[0]).toMatchObject({ origin: 'default' });
  });

  it('序号延续：目录已有 session_2 时新会话得名 session_3', async () => {
    const dir = await tempDir();
    const rec = new TraceRecorder({ outputDir: dir });
    await rec.appendTitle('old', 'session_2', 'default');
    const runtime = makeRuntime({ dir, reply: '答', autoTitle: false });
    await runAndRecord(runtime, '问', noopViewer);
    const metas = await metasOf(dir, runtime.session.id);
    expect(metas[0]).toMatchObject({ title: 'session_3' });
  });
});

describe('标题清洗与宽度截断（rename 与 auto 共用的前端规则）', () => {
  it('cleanTitle：折叠空白、剥引号、去控制字符；全空判无效', () => {
    expect(cleanTitle('  “B站  热门\n视频”  ')).toBe('B站 热门 视频'); // \n 算控制字符→空格，再折叠
    expect(cleanTitle('“带”后缀」')).toBe('带”后缀');
    expect(cleanTitle('   "」』  ')).toBeUndefined();
    expect(cleanTitle('a\u0000b')).toBe('a b');
  });

  it('truncateToWidth：按可视列宽（全角=2 列）', () => {
    expect(truncateToWidth('中文abc', 6)).toBe('中文ab'); // 2+2+1+1 正好 6 列
    expect(truncateToWidth('中文abc', 5)).toBe('中文a');
    expect(truncateToWidth('中文abc', 99)).toBe('中文abc');
    expect(truncateToWidth('一二三', 4)).toBe('一二');
  });
});
