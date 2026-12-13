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

/** 记名后端：把每次 chat/chatStream 尝试写进 log，便于断言尝试序。 */
function counted(name: string, fails: boolean | (() => boolean), log: string[]): LLMProvider {
  const isFailing = (): boolean => typeof fails === 'function' ? fails() : fails;
  return {
    model: name,
    async chat(): Promise<ChatResponse> {
      log.push(name);
      if (isFailing()) {throw new Error(`${name} 故障`);}
      return { message: assistant(name), finishReason: 'stop' };
    },
    async *chatStream() {
      log.push(name);
      if (isFailing()) {throw new Error(`${name} 故障`);}
      yield { type: 'text-delta', delta: name };
      yield { type: 'end', finishReason: 'stop' };
    },
  };
}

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

describe('失败冷却（每轮不再白烧必然失败的请求）', () => {
  it('失败后端在冷却期内被排到末尾，后续调用从可用后端起步', async () => {
    const log: string[] = [];
    const router = new LLMProviderRouter([counted('a', true, log), counted('b', false, log)], { cooldownMs: 1000 });
    await router.chat([]);
    await router.chat([]);
    await router.chat([]);
    // 首轮 a 失败 → b 成功；后两轮都应直接打 b，不再试探 a。
    expect(log).toEqual(['a', 'b', 'b', 'b']);
  });

  it('冷却窗口过期后恢复原位，后端复原则回到首选', async () => {
    let now = 0;
    const log: string[] = [];
    const router = new LLMProviderRouter([counted('a', true, log), counted('b', false, log)],
      { cooldownMs: 1000, now: () => now });
    await router.chat([]);
    expect(log).toEqual(['a', 'b']);
    now = 1000; // 恰好到期：>= 冷却窗口即恢复
    await router.chat([]);
    expect(log).toEqual(['a', 'b', 'a', 'b']);
  });

  it('冷却中的后端排到末尾兜底：前面全失败才轮到它，抛最后一个错误', async () => {
    const log: string[] = [];
    let bCalls = 0;
    const bFails = (): boolean => { bCalls += 1; return bCalls > 1; }; // 首轮可用，之后故障
    const router = new LLMProviderRouter([counted('a', true, log), counted('b', bFails, log)], { cooldownMs: 1000 });
    await router.chat([]); // a 失败进冷却 → b 成功
    // 第二轮从 b 起步（b 也失败）→ 才轮到排在末尾的 a；抛的是最后一个错误。
    await expect(router.chat([])).rejects.toThrow('a 故障');
    expect(log).toEqual(['a', 'b', 'b', 'a']);
  });

  it('全部后端都在冷却时退回原序（顺序确定，仍逐个尝试到全线失败）', async () => {
    const log: string[] = [];
    const router = new LLMProviderRouter([counted('a', true, log), counted('b', true, log)], { cooldownMs: 1000 });
    await expect(router.chat([])).rejects.toThrow('b 故障');
    await expect(router.chat([])).rejects.toThrow('b 故障');
    // 没有"未冷却"的后端可起步时，attempts 就是原序——不引入按失败时刻排序的不确定性。
    expect(log).toEqual(['a', 'b', 'a', 'b']);
  });

  it('另一后端成功不清掉该后端的冷却（它没被证明恢复）', async () => {
    const log: string[] = [];
    let aFails = true;
    const a: LLMProvider = {
      model: 'a',
      async chat(): Promise<ChatResponse> {
        log.push('a');
        if (aFails) {throw new Error('a 故障');}
        return { message: assistant('a'), finishReason: 'stop' };
      },
      async *chatStream() { throw new Error('未用于本用例'); },
    };
    const router = new LLMProviderRouter([a, counted('b', false, log)], { cooldownMs: 1000 });
    await router.chat([]);
    await router.chat([]);
    expect(log).toEqual(['a', 'b', 'b']);
    aFails = false;
    // 仍在冷却：不会因 b 一直成功就提前重试 a。
    await router.chat([]);
    expect(log).toEqual(['a', 'b', 'b', 'b']);
  });

  it('cooldownMs=0 关闭冷却，保持旧行为', async () => {
    const log: string[] = [];
    const router = new LLMProviderRouter([counted('a', true, log), counted('b', false, log)], { cooldownMs: 0 });
    await router.chat([]);
    await router.chat([]);
    expect(log).toEqual(['a', 'b', 'a', 'b']);
  });

  it('流式路径同样享受冷却；已产出增量后仍不切换后端', async () => {
    const log: string[] = [];
    const router = new LLMProviderRouter([counted('a', true, log), counted('b', false, log)], { cooldownMs: 1000 });
    for (let i = 0; i < 2; i += 1) {
      const chunks = [];
      for await (const chunk of router.chatStream([])) {chunks.push(chunk);}
      expect(chunks.length).toBeGreaterThan(0);
    }
    expect(log).toEqual(['a', 'b', 'b']);
  });
});
