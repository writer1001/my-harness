/**
 * vision-pipeline.test.ts —— 工具下载的图片到模型视觉输入的完整链路钉桩
 *
 * 覆盖三段：image-view 按魔数识别并输出 base64 附件；AgentLoop 把附件转成紧随 tool 消息的
 * user 消息（三家方言都不接受 tool 消息带图）；三家方言各自把 image_data 映射成自己的
 * wire 形态，无视觉能力时退为文字占位而非静默丢图。零网络。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentLoop } from '../../src/core/agent-loop/index.js';
import { buildAssistantMessage, buildToolCall, ScriptedLLMProvider } from '../../src/implementations/llm/index.js';
import { AnthropicProvider } from '../../src/implementations/llm/anthropic-provider.js';
import { GeminiProvider } from '../../src/implementations/llm/gemini-provider.js';
import { OpenAICompatibleProvider } from '../../src/implementations/llm/openai-compatible.js';
import { ImageViewTool } from '../../src/implementations/tools/index.js';
import { createMessage, Session } from '../../src/implementations/session/index.js';
import { replayHistory } from '../../src/trace/reader.js';
import type { Message, ToolResult } from '../../src/types/index.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const json = (body: Record<string, unknown>): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

describe('ImageViewTool', () => {
  it('按魔数识别 PNG 并返回 base64 图像附件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-image-'));
    dirs.push(root);
    await writeFile(join(root, 'rank.png'), PNG);
    const tool = new ImageViewTool({ root });
    const result = await tool.execute({ filename: 'rank.png' }, { sessionId: 's' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('image/png');
      expect(result.images).toEqual([{ mediaType: 'image/png', data: PNG.toString('base64') }]);
    }
  });

  it('非图片、不存在与超限分别按类别拒绝，不把二进制塞进上下文', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-image-bad-'));
    dirs.push(root);
    await writeFile(join(root, 'text.txt'), 'hello');
    await writeFile(join(root, 'big.png'), Buffer.concat([PNG, Buffer.alloc(300)]));
    const tool = new ImageViewTool({ root, maxBytes: 100 });
    const bad = await tool.execute({ filename: 'text.txt' }, { sessionId: 's' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {expect(bad.errorKind).toBe('binary');}
    const missing = await tool.execute({ filename: 'none.png' }, { sessionId: 's' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {expect(missing.errorKind).toBe('not-found');}
    const big = await tool.execute({ filename: 'big.png' }, { sessionId: 's' });
    expect(big.ok).toBe(false);
    if (!big.ok) {expect(big.errorKind).toBe('size');}
  });
});

describe('AgentLoop 图片附件接线', () => {
  it('工具返回 images 时，tool 消息之后追加带 image_data 的 user 消息；trace 重放还原', async () => {
    const root = await mkdtemp(join(tmpdir(), 'myharness-image-loop-'));
    dirs.push(root);
    await writeFile(join(root, 'chart.png'), PNG);
    const tool = new ImageViewTool({ root });
    const provider = new ScriptedLLMProvider('mock', [
      buildAssistantMessage('', [buildToolCall('image-view', { filename: 'chart.png' }, 'c1')]),
      buildAssistantMessage('看到了'),
    ]);
    const session = new Session();
    const agent = new AgentLoop({ freshTurns: 0, toolTimeoutMs: 0, maxParallelTools: 8, toolTimeoutCapMs: 0,
      toolResultReserveMs: 0, llm: provider, session, maxTurns: 5, tools: [tool] });
    await agent.run('看图');
    const history = session.getHistory();
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    const imageMessage = history[3];
    expect(imageMessage?.metadata).toEqual({ kind: 'tool-image', toolCallId: 'c1' });
    expect(imageMessage?.content).toContainEqual({ type: 'image_data', mediaType: 'image/png', data: PNG.toString('base64') });
    // 落盘的 run 事件按原顺序重放，图片片段不丢。
    const records = [{ type: 'run' as const, sessionId: session.id, profileName: 'p', startedAt: 'x', endedAt: 'x',
      input: '看图', turns: 2, finishReason: 'stop', toolCallsCount: 1, messages: history.slice(1) }];
    expect(replayHistory(records).map((m) => m.content)).toEqual(history.slice(1).map((m) => m.content));
  });
});

describe('三家方言的 image_data 映射', () => {
  const message: Message = createMessage({ role: 'user', content: [
    { type: 'text', text: '看图' }, { type: 'image_data', mediaType: 'image/png', data: 'QUJD' },
  ] });
  const image: ToolResult = { ok: true, data: '' };

  it('OpenAI 方言：data URL；无视觉时文字占位', async () => {
    for (const supportsVision of [true, false]) {
      const out: Record<string, unknown>[] = [];
      const p = new OpenAICompatibleProvider({ name: 'o', apiKey: 'k', model: 'm', baseUrl: 'https://x.test/v1',
        supportsVision,
        fetchImpl: async (_url, init) => { out.push(JSON.parse(String(init?.body)) as Record<string, unknown>); return json({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }); } });
      await p.chat([message]);
      const content = (out[0]?.['messages'] as Array<{ content: unknown }>)[0]?.content;
      if (supportsVision) {
        expect(content).toContainEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } });
      } else {
        expect(String(content)).toContain('图片');
      }
    }
  });

  it('Anthropic 方言：base64 source；无视觉时文字占位', async () => {
    for (const supportsVision of [true, false]) {
      const out: Record<string, unknown>[] = [];
      const p = new AnthropicProvider({ supportsVision, cacheControl: false, apiKey: 'k', model: 'm', baseUrl: 'https://x.test',
        fetchImpl: async (_url, init) => { out.push(JSON.parse(String(init?.body)) as Record<string, unknown>); return json({ content: [], stop_reason: 'end_turn' }); } });
      await p.chat([message]);
      const content = out[0]?.['messages'] as Array<{ content: Array<Record<string, unknown>> }>;
      if (supportsVision) {
        expect(content[0]?.content).toContainEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
      } else {
        expect(String(content[0]?.content.map((b) => b['text'] ?? '').join(''))).toContain('图片');
      }
    }
  });

  it('Gemini 方言：inlineData；无视觉时文字占位，URL 型图片仍占位', async () => {
    for (const supportsVision of [true, false]) {
      const out: Record<string, unknown>[] = [];
      const p = new GeminiProvider({ supportsVision, apiKey: 'k', model: 'm', baseUrl: 'https://x.test',
        fetchImpl: async (_url, init) => { out.push(JSON.parse(String(init?.body)) as Record<string, unknown>); return json({ candidates: [] }); } });
      await p.chat([message]);
      const parts = (out[0]?.['contents'] as Array<{ parts: Array<Record<string, unknown>> }>)[0]?.parts;
      if (supportsVision) {
        expect(parts).toContainEqual({ inlineData: { mimeType: 'image/png', data: 'QUJD' } });
      } else {
        expect(String(parts?.[1]?.['text'])).toContain('图片');
      }
    }
    void image;
  });
});
