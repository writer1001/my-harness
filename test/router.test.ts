import { describe, expect, it } from 'vitest';
import { LLMProviderRouter } from '../src/implementations/llm/index.js';
import type { ChatResponse, LLMProvider, Message } from '../src/types/index.js';

const assistant = (text: string): Message =>
  ({ id: 'id', role: 'assistant', content: [{ type: 'text', text }], createdAt: 0 });

const failing: LLMProvider = {
  model: 'bad',
  async chat(): Promise<ChatResponse> { throw new Error('网络错误'); },
  async *chatStream() { throw new Error('网络错误'); },
};
const good: LLMProvider = {
  model: 'good',
  async chat(): Promise<ChatResponse> { return { message: assistant('好答案'), finishReason: 'stop' }; },
  async *chatStream() { yield { type: 'text-delta', delta: '好' }; yield { type: 'end', finishReason: 'stop' }; },
};

describe('LLMProviderRouter', () => {
  it('第一个失败自动切第二个', async () => {
    const router = new LLMProviderRouter([failing, good]);
    const response = await router.chat([]);
    expect((response.message.content[0] as { text: string }).text).toBe('好答案');
  });

  it('全部失败抛最后一个错误', async () => {
    const router = new LLMProviderRouter([failing, failing]);
    await expect(router.chat([])).rejects.toThrow('网络错误');
  });
});
