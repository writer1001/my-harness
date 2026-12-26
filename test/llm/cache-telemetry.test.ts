/**
 * cache-telemetry.test.ts —— 缓存命中遥测（D1）
 *
 * 钉住三家方言把厂商的缓存命中字段翻成领域 TokenUsage.cachedTokens，
 * 以及累积/呈现口径。厂商不报时字段必须缺席（不伪造 0），
 * 因为"缺席"与"0% 命中"是两种完全不同的诊断信号。
 */
import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider } from '../../src/implementations/llm/index.js';
import { AnthropicProvider } from '../../src/implementations/llm/anthropic-provider.js';
import { GeminiProvider } from '../../src/implementations/llm/gemini-provider.js';
import { addUsage } from '../../src/utils/usage.js';
import { cacheHitText, cacheWriteText } from '../../src/utils/format.js';

const json = (obj: unknown): Response => new Response(JSON.stringify(obj), {
  status: 200, headers: { 'content-type': 'application/json' },
});

describe('缓存命中遥测：三家方言的阻塞响应', () => {
  it('OpenAI 风格：prompt_tokens_details.cached_tokens 映射为 cachedTokens', async () => {
    const p = new OpenAICompatibleProvider({ supportsVision: false,
      name: 'openai', apiKey: 'k', model: 'm', baseUrl: 'https://api.openai.com',
      fetchImpl: async () => json({
        choices: [{ message: { content: '答' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020,
          prompt_tokens_details: { cached_tokens: 800 } },
      }),
    });
    const r = await p.chat([{ id: '1', role: 'user', content: [{ type: 'text', text: 'hi' }], createdAt: 0 }]);
    expect(r.usage).toEqual({ promptTokens: 1000, completionTokens: 20, totalTokens: 1020, cachedTokens: 800 });
  });

  it('DeepSeek 经典：prompt_cache_hit_tokens 也映射为 cachedTokens', async () => {
    const p = new OpenAICompatibleProvider({ supportsVision: false,
      name: 'deepseek', apiKey: 'k', model: 'm', baseUrl: 'https://api.deepseek.com',
      fetchImpl: async () => json({
        choices: [{ message: { content: '答' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020,
          prompt_cache_hit_tokens: 600, prompt_cache_miss_tokens: 400 },
      }),
    });
    const r = await p.chat([{ id: '1', role: 'user', content: [{ type: 'text', text: 'hi' }], createdAt: 0 }]);
    expect(r.usage?.cachedTokens).toBe(600);
  });

  it('Anthropic：cache_read_input_tokens 映射为 cachedTokens', async () => {
    const p = new AnthropicProvider({ supportsVision: false, cacheControl: false,
      apiKey: 'k', model: 'm', baseUrl: 'https://api.anthropic.com',
      fetchImpl: async () => json({
        content: [{ type: 'text', text: '答' }], stop_reason: 'end_turn',
        usage: { input_tokens: 300, output_tokens: 10, cache_read_input_tokens: 250 },
      }),
    });
    const r = await p.chat([{ id: '1', role: 'user', content: [{ type: 'text', text: 'hi' }], createdAt: 0 }]);
    expect(r.usage?.cachedTokens).toBe(250);
  });

  it('Gemini：cachedContentTokenCount 映射为 cachedTokens', async () => {
    const p = new GeminiProvider({ supportsVision: false,
      apiKey: 'k', model: 'm', baseUrl: 'https://generativelanguage.googleapis.com',
      fetchImpl: async () => json({
        candidates: [{ content: { parts: [{ text: '答' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 8, totalTokenCount: 508, cachedContentTokenCount: 400 },
      }),
    });
    const r = await p.chat([{ id: '1', role: 'user', content: [{ type: 'text', text: 'hi' }], createdAt: 0 }]);
    expect(r.usage?.cachedTokens).toBe(400);
  });

  it('厂商不报缓存字段时 cachedTokens 缺席，不伪造 0', async () => {
    const p = new OpenAICompatibleProvider({ supportsVision: false,
      name: 'plain', apiKey: 'k', model: 'm', baseUrl: 'https://x.test',
      fetchImpl: async () => json({
        choices: [{ message: { content: '答' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }),
    });
    const r = await p.chat([{ id: '1', role: 'user', content: [{ type: 'text', text: 'hi' }], createdAt: 0 }]);
    expect(r.usage).toEqual({ promptTokens: 10, completionTokens: 2, totalTokens: 12 });
    expect('cachedTokens' in (r.usage ?? {})).toBe(false);
  });
});

describe('缓存命中遥测：累积与呈现口径', () => {
  it('addUsage 累加命中数；一侧缺席时以另一侧为准，双侧缺席则保持缺席', () => {
    const sum = addUsage(
      { promptTokens: 100, completionTokens: 10, totalTokens: 110, cachedTokens: 80 },
      { promptTokens: 200, completionTokens: 20, totalTokens: 220, cachedTokens: 150 },
    );
    expect(sum.cachedTokens).toBe(230);
    expect(addUsage({ promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedTokens: 5 },
      { promptTokens: 1, completionTokens: 1, totalTokens: 2 }).cachedTokens).toBe(5);
    expect('cachedTokens' in addUsage(
      { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    )).toBe(false);
  });

  it('cacheHitText：按 promptTokens 求百分比，缺席/零分母返回缺席', () => {
    expect(cacheHitText({ promptTokens: 1000, completionTokens: 5, totalTokens: 1005, cachedTokens: 820 }))
      .toBe('缓存命中 82% (820)');
    expect(cacheHitText({ promptTokens: 10, completionTokens: 2, totalTokens: 12 })).toBeUndefined();
    expect(cacheHitText({ promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0 })).toBeUndefined();
    expect(cacheHitText(undefined)).toBeUndefined();
  });
});

describe('缓存写入溢价遥测（F2：判断显式断点划不划算）', () => {
  const history = [{ id: '1', role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }], createdAt: 0 }];

  it('Anthropic 阻塞响应：cache_creation_input_tokens 映射为 cacheCreationTokens', async () => {
    const p = new AnthropicProvider({ supportsVision: false, cacheControl: false,
      apiKey: 'k', model: 'm', baseUrl: 'https://api.anthropic.com',
      fetchImpl: async () => json({
        content: [{ type: 'text', text: '答' }], stop_reason: 'end_turn',
        usage: { input_tokens: 300, output_tokens: 10, cache_read_input_tokens: 250, cache_creation_input_tokens: 50 },
      }),
    });
    const r = await p.chat(history);
    expect(r.usage).toEqual({
      promptTokens: 300, completionTokens: 10, totalTokens: 310,
      cachedTokens: 250, cacheCreationTokens: 50,
    });
  });

  it('Anthropic 流式：message_start 的写入量与命中量都进入 usage 事件', async () => {
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","usage":{"input_tokens":300,"cache_read_input_tokens":250,"cache_creation_input_tokens":50}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n');
    const p = new AnthropicProvider({ supportsVision: false, cacheControl: false,
      apiKey: 'k', model: 'm', baseUrl: 'https://x.test',
      fetchImpl: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    });
    const chunks = [];
    for await (const c of p.chatStream(history)) {chunks.push(c);}
    const usage = chunks.find((c) => c.type === 'usage');
    expect(usage?.type === 'usage' && usage.usage).toEqual({
      promptTokens: 300, completionTokens: 10, totalTokens: 310,
      cachedTokens: 250, cacheCreationTokens: 50,
    });
  });

  it('addUsage 累加写入量；一侧/双侧缺席的语义与命中数一致', () => {
    const sum = addUsage(
      { promptTokens: 100, completionTokens: 10, totalTokens: 110, cacheCreationTokens: 30 },
      { promptTokens: 200, completionTokens: 20, totalTokens: 220, cacheCreationTokens: 70 },
    );
    expect(sum.cacheCreationTokens).toBe(100);
    expect(addUsage({ promptTokens: 1, completionTokens: 1, totalTokens: 2, cacheCreationTokens: 5 },
      { promptTokens: 1, completionTokens: 1, totalTokens: 2 }).cacheCreationTokens).toBe(5);
    expect('cacheCreationTokens' in addUsage(
      { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    )).toBe(false);
  });

  it('cacheWriteText：只在方言上报且大于 0 时出现', () => {
    expect(cacheWriteText({ promptTokens: 1000, completionTokens: 5, totalTokens: 1005, cacheCreationTokens: 1200 }))
      .toBe('缓存写入 1.2k');
    expect(cacheWriteText({ promptTokens: 1, completionTokens: 1, totalTokens: 2 })).toBeUndefined();
    expect(cacheWriteText({ promptTokens: 1, completionTokens: 1, totalTokens: 2, cacheCreationTokens: 0 })).toBeUndefined();
    expect(cacheWriteText(undefined)).toBeUndefined();
  });
});
