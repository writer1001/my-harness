import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildRuntime, runAndRecord } from '../../src/app/runtime.js';
import { preferPlatformModel } from '../../src/bench/run-bench.js';
import { parseArgs } from '../../src/cli/parse-args.js';
import { formatRecords } from '../../src/cli/trace.js';
import { createSilentViewer } from '../../src/cli/turn-view.js';
import { loadConfig } from '../../src/config/loader.js';
import { extractText } from '../../src/core/agent-loop/index.js';
import { buildAssistantMessage, ScriptedLLMProvider } from '../../src/implementations/llm/index.js';
import { reviewContext } from '../../src/observability/context-review.js';
import { messageSegment, sessionMarkdown, timeline } from '../../src/panel/sessions.js';
import { listTraces, readTraceRecords, replayHistory } from '../../src/trace/index.js';

const dirs: string[] = [];
afterEach(async () => {await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'myharness-inject-'));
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
  const config = await loadConfig(configPath, { traceDir });
  const llm = new ScriptedLLMProvider('stub', [buildAssistantMessage('回答')]);
  return { traceDir, root, config, configPath, cache: config.cache, presetDir, llm };
}

it('新会话可在首轮前多次注入，恢复后仍按原顺序发送，注入不会被重复记进 run', async () => {
  const ctx = await setup();
  const model = vi.spyOn(ctx.llm, 'chat');
  const original = await buildRuntime(ctx.config, ctx);
  await original.injectContext('说明一', 'repl-inject');
  await original.injectContext('说明二', 'repl-inject');
  expect(model).not.toHaveBeenCalled();
  const id = original.session.id;
  const path = original.recorder.fileFor(id);
  const restored = await buildRuntime(ctx.config, { ...ctx, restoreSessionId: id });
  await restored.injectContext('说明三', 'cli-inject');
  expect(model).not.toHaveBeenCalled();
  await runAndRecord(restored, '问题', createSilentViewer());
  expect(model.mock.calls[0]?.[0].slice(1).map(extractText)).toEqual(['说明一', '说明二', '说明三', '问题']);
  expect(model).toHaveBeenCalledTimes(1);
  const read = await readTraceRecords(path);  expect(read.records.map((r) => r.type)).toEqual(['meta', 'context', 'context', 'context', 'run']);
  expect(replayHistory(read.records).map(extractText)).toEqual(['说明一', '说明二', '说明三', '问题', '回答']);
  expect(reviewContext(read.records)).toMatchObject({ runs: 1, messages: 5, chars: 13, largestMessageChars: 3 });
  expect(await listTraces(ctx.traceDir)).toMatchObject([{ title: 'session_1', userMessages: 4 }]);
  expect(formatRecords(read.records)).toContain('上下文注入（cli-inject）：说明三');
  expect(await sessionMarkdown(ctx, id)).toContain('上下文注入（cli-inject）**：说明三');
  expect((await timeline(ctx, id))?.items).toEqual(expect.arrayContaining([
    { kind: 'user', index: 2, text: '[注入·cli-inject] 说明三' }, expect.objectContaining({ kind: 'assistant', index: 4 }),
  ]));
  expect(await messageSegment(ctx, id, 4, 0)).toMatchObject({ text: '回答', role: 'assistant' });
});

it('磁盘写失败向调用方报错，窗口不出现一条未落盘的注入', async () => {
  const ctx = await setup();
  const runtime = await buildRuntime(ctx.config, ctx);
  await runtime.injectContext('已保存', 'repl-inject');
  await rm(ctx.traceDir, { recursive: true });
  await writeFile(ctx.traceDir, 'not a directory');
  await expect(runtime.injectContext('不能保存', 'repl-inject')).rejects.toThrow();
  expect(runtime.session.getHistory().slice(1).map(extractText)).toEqual(['已保存']);
});

it('形状不合法的 context 计入坏行且不进窗口', async () => {
  const ctx = await setup();
  const runtime = await buildRuntime(ctx.config, ctx);
  await runtime.injectContext('正常文本', 'repl-inject');
  const path = runtime.recorder.fileFor(runtime.session.id);
  const [record] = (await readFile(path, 'utf8')).trim().split('\n').slice(-1).map((line) => JSON.parse(line));
  await appendFile(path, [
    { ...record, message: {} }, { ...record, message: { ...record.message, role: 'system' } },
  ].map((record) => `${JSON.stringify(record)}\n`).join(''));
  const read = await readTraceRecords(path);
  expect(read).toMatchObject({ invalid: 2, malformed: 0 });
  expect(replayHistory(read.records).map(extractText)).toEqual(['正常文本']);
});

it('continue 注入支持分写和等号，拒绝空白和误用，不改变评测的题面解析', () => {
  expect(parseArgs(['continue', 's1', '--inject', '补充'])).toMatchObject({ type: 'continue', sessionId: 's1', inject: '补充' });
  expect(parseArgs(['continue', 's1', '--inject=--开头'])).toMatchObject({ type: 'continue', inject: '--开头' });
  for (const args of [['continue', 's1', '--inject'], ['continue', 's1', '--inject=  '], ['prompt', '题目', '--inject', 'x']]) {
    expect(parseArgs(args)).toMatchObject({ type: 'error' });
  }
  const bench = ['--baseurl', 'https://example.test', '--key', 'test', 'prompt'];
  expect(parseArgs([...bench, '--inject 是题面'])).toMatchObject({ type: 'bench', text: '--inject 是题面' });
  expect(parseArgs([...bench, '题面', '--inject', '额外值'])).toMatchObject({ type: 'error' });
});

it('目标模型按 deepseek-flash 前缀优先，其他厂商的 Flash 不参与匹配', () => {
  expect(preferPlatformModel(['default-model', 'other-v4-flash', 'deepseek-flash-1214'])).toBe('deepseek-flash-1214');
  expect(preferPlatformModel(['default-model', 'other-v4-flash'])).toBe('default-model');
  expect(preferPlatformModel([])).toBeUndefined();
});
