/**
 * profile-change.test.ts —— 角色切换记录（普通运行时）的接线钉桩
 *
 * profile-change meta 记的是"用户显式覆盖了角色"这个动作，判定锚点是
 * "不显式覆盖时本轮会用到的角色"：续跑沿用上一次所载，新会话取配置缺省。
 * 普通运行时的接线曾因比较对象错误成为死分支（profileName 先被显式值覆盖，
 * 差值恒假），故把锚点的判别情形钉住：新会话覆盖才记、新会话传缺省不记、
 * 续跑指定与上次相同的角色不记、不同才记。子运行时的接线由 subagent.test.ts 钉。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRuntime } from '../../src/app/runtime.js';
import { loadConfig } from '../../src/config/loader.js';
import { buildAssistantMessage, ScriptedLLMProvider } from '../../src/implementations/llm/index.js';
import { createMessage } from '../../src/implementations/session/index.js';
import { TraceRecorder } from '../../src/trace/recorder.js';
import { readTraceFile } from '../../src/trace/reader.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'myharness-profile-change-'));
  dirs.push(root);
  const configPath = join(root, 'config.json');
  const traceDir = join(root, 'traces');
  const presetDir = join(root, 'profiles');
  await writeFile(configPath, JSON.stringify({
    llmProviders: [{ type: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', model: 'unused', apiKey: 'unused' }],
    defaults: { maxTurns: 4, temperature: 0.2, topP: 1, maxTokens: 256 },
    search: { keys: { tavily: 'unused' } }, traceDir, trace: { autoTitle: false }, profile: 'spider', pluginDirs: [],
  }));
  await mkdir(presetDir);
  await writeFile(join(presetDir, 'spider.json'), JSON.stringify({ systemPrompt: 'test', tools: [] }));
  await writeFile(join(presetDir, 'bench.json'), JSON.stringify({ systemPrompt: 'test', tools: [] }));
  const config = await loadConfig(configPath, { traceDir });
  const llm = new ScriptedLLMProvider('stub', [buildAssistantMessage('回答')]);
  return { root, config, traceDir, presetDir, llm };
}

/** 读会话文件里全部 profile-change 的 profile；文件不存在或读不出 = 无记录。 */
async function profileChanges(path: string): Promise<readonly string[]> {
  try {
    const records = await readTraceFile(path);
    return records.flatMap((r) => r.type === 'meta' && r.kind === 'profile-change' ? [r.profile] : []);
  } catch {
    return [];
  }
}

describe('profile-change 接线（普通运行时）', () => {
  it('新会话显式覆盖缺省角色：落一条切换记录', async () => {
    const ctx = await setup();
    const runtime = await buildRuntime(ctx.config, { profile: 'bench', presetDir: ctx.presetDir, root: ctx.root, llm: ctx.llm });
    expect(await profileChanges(runtime.recorder.fileFor(runtime.session.id))).toEqual(['bench']);
  });

  it('新会话显式传缺省角色：不算切换，不落记录', async () => {
    const ctx = await setup();
    const runtime = await buildRuntime(ctx.config, { profile: 'spider', presetDir: ctx.presetDir, root: ctx.root, llm: ctx.llm });
    expect(await profileChanges(runtime.recorder.fileFor(runtime.session.id))).toEqual([]);
  });

  it('续跑：指定与上次相同的角色是沿用不记，不同才算切换', async () => {
    const ctx = await setup();
    const rec = new TraceRecorder({ outputDir: ctx.traceDir });
    await rec.recordRun({
      type: 'run', sessionId: 's1', profileName: 'bench', startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z', input: 'q', turns: 1, finishReason: 'stop', toolCallsCount: 0,
      messages: [createMessage({ role: 'user', content: 'q' }), createMessage({ role: 'assistant', content: 'a' })],
    });
    // 续跑显式指定 bench（与上次所载相同）：确认沿用，不落记录。
    await buildRuntime(ctx.config, { restoreSessionId: 's1', profile: 'bench', presetDir: ctx.presetDir, root: ctx.root, llm: ctx.llm });
    expect(await profileChanges(rec.fileFor('s1'))).toEqual([]);
    // 续跑显式指定 spider（与上次不同）：角色确实变了，落一条。
    await buildRuntime(ctx.config, { restoreSessionId: 's1', profile: 'spider', presetDir: ctx.presetDir, root: ctx.root, llm: ctx.llm });
    expect(await profileChanges(rec.fileFor('s1'))).toEqual(['spider']);
  });
});
