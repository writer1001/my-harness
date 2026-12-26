import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, defaultConfigCandidates, hoursToMs, mbToBytes, msToHours, bytesToMb } from '../../src/config/loader.js';
import { createLLMProvider } from '../../src/implementations/llm/index.js';

const created: string[] = [];
async function writeConfig(content: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-config-'));
  created.push(dir);
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify(content), 'utf8');
  return path;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const FULL = {
  llmProviders: [{ type: 'openai-chat', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'sk-x' }],
  defaults: { maxTurns: 10, temperature: 0.7, topP: 1, maxTokens: 4096 },
  search: { keys: { tavily: 'tvly-test' } },
  profile: 'spider',
  traceDir: 'traces',
};

describe('loadConfig', () => {
  it('空配置报错（必填字段缺失）', async () => {
    const path = await writeConfig({});
    await expect(loadConfig(path)).rejects.toThrow('不符合 schema');
  });

  it('缺 llmProviders 报错', async () => {
    const { llmProviders: _omit, ...rest } = FULL;
    const path = await writeConfig(rest);
    await expect(loadConfig(path)).rejects.toThrow('llmProviders');
  });

  it('缺 defaults 报错（必填）', async () => {
    const { defaults: _omit, ...rest } = FULL;
    const path = await writeConfig(rest);
    await expect(loadConfig(path)).rejects.toThrow('不符合 schema');
  });

  it('已迁移的检索旧键响亮拒绝，不静默剥掉', async () => {
    for (const legacy of ['apiKey', 'serperKey'] as const) {
      const path = await writeConfig({ ...FULL, search: { [legacy]: 'k' } });
      await expect(loadConfig(path)).rejects.toThrow(`已迁移的键 search.${legacy}`);
    }
  });

  it('anthropic / gemini 的 baseUrl 只接受站点根，带版本段报错；openai-chat 不受限', async () => {
    for (const [type, version] of [['anthropic', '/v1'], ['gemini', '/v1beta']] as const) {
      const path = await writeConfig({ ...FULL, llmProviders: [{ type, baseUrl: `https://gw.test${version}`, model: 'm', apiKey: 'k' }] });
      await expect(loadConfig(path)).rejects.toThrow(`不要带 ${version}`);
    }
    const path = await writeConfig({ ...FULL, llmProviders: [{ type: 'openai-chat', baseUrl: 'https://api.openai.com/v1', model: 'm', apiKey: 'k' }] });
    await expect(loadConfig(path)).resolves.toMatchObject({ llmProviders: [{ baseUrl: 'https://api.openai.com/v1' }] });
  });

  it('完整配置正常加载', async () => {
    const path = await writeConfig(FULL);
    const config = await loadConfig(path);
    expect(config.llmProviders[0]?.baseUrl).toBe('https://api.deepseek.com');
    expect(config.llmProviders[0]?.model).toBe('deepseek-chat');
    expect(config.defaults.maxTurns).toBe(10);
    expect(config.profile).toBe('spider');
    expect(config.traceDir).toBe('traces');
  });

  it('整块配置省略仍得到缺省：缺省值只在 schema.ts 声明一处，loader 不另存副本', async () => {
    // FULL 没有 crawl/cache/memory/agentsMd/trace/bench 块：归一化 + schema .default() 应让所有字段确定。
    const path = await writeConfig(FULL);
    const config = await loadConfig(path);
    expect(config.crawlRobots).toBe('respect');
    expect(config.crawlSession).toBe(true);
    expect(config.traceAutoTitle).toBe(true);
    expect(config.cache.enabled).toBe(true);
    expect(config.cache.ttlMs).toBe(hoursToMs(6));
    expect(config.cache.maxEntries).toBe(500);
    expect(config.memoryDir).toBe('memory');
    expect(config.memoryIndexMaxChars).toBe(3000);
    expect(config.agentsMdEnabled).toBe(true);
    expect(config.agentsMdMaxChars).toBe(4000);
    expect(config.searchOrder).toEqual(['serper', 'tavily', 'duckduckgo']);
    expect(config.bench.profile).toBe('bench');
    expect(config.bench.platformLimitMs).toBe(60_000);
    expect(config.bench.budgetMs).toBe(52_000);
    expect(config.bench.persist).toBe(true);
    expect(config.bench.persistDir).toBe('bench-runs');
  });

  it('覆盖项优先级高于文件', async () => {
    const path = await writeConfig(FULL);
    const config = await loadConfig(path, { profile: 'translator' });
    expect(config.profile).toBe('translator');
  });

  it('crawl 块：省略默认 respect；提供则透传 robots/cookiesPath', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.crawlRobots).toBe('respect');
    expect('crawlCookiesPath' in bare).toBe(false);

    const path = await writeConfig({ ...FULL, crawl: { robots: 'ignore', cookiesPath: 'input/cookies.txt' } });
    const config = await loadConfig(path);
    expect(config.crawlRobots).toBe('ignore');
    expect(config.crawlCookiesPath).toBe('input/cookies.txt');
  });

  it('supportsVision 与 provider 数组逐项解析（缺省 false）', async () => {
    const path = await writeConfig({
      ...FULL,
      llmProviders: [
        { type: 'openai-chat', baseUrl: 'https://a', model: 'chat', apiKey: 'k' },
        { type: 'anthropic', baseUrl: 'https://b', model: 'vl', apiKey: 'k', supportsVision: true },
      ],
    });
    const config = await loadConfig(path);
    expect(config.llmProviders[0]?.supportsVision).toBe(false);
    expect(config.llmProviders[1]?.supportsVision).toBe(true);
  });

  it('supportsTools：缺省 true；显式 false 透传', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.llmProviders[0]?.supportsTools).toBe(true);

    const off = await loadConfig(await writeConfig({
      ...FULL, llmProviders: [{ ...FULL.llmProviders[0], supportsTools: false }],
    }));
    expect(off.llmProviders[0]?.supportsTools).toBe(false);
  });

  it('cacheControl：缺省 false；显式 true 透传', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.llmProviders[0]?.cacheControl).toBe(false);

    const on = await loadConfig(await writeConfig({
      ...FULL, llmProviders: [{ ...FULL.llmProviders[0], type: 'anthropic', cacheControl: true }],
    }));
    expect(on.llmProviders[0]?.cacheControl).toBe(true);
  });

  it('routing：省略无键；合法下标透传；越界装载期报错', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect('routing' in bare).toBe(false);

    const split = await loadConfig(await writeConfig({
      ...FULL, routing: { title: [0], summarize: [0] },
    }));
    expect(split.routing).toEqual({ title: [0], summarize: [0] });

    await expect(loadConfig(await writeConfig({ ...FULL, routing: { title: [3] } })))
      .rejects.toThrow('只有 1 项');
  });

  it('trace 块：省略=autoTitle 开；显式 false 则关', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.traceAutoTitle).toBe(true);

    const off = await loadConfig(await writeConfig({ ...FULL, trace: { autoTitle: false } }));
    expect(off.traceAutoTitle).toBe(false);
  });

  it('defaults.toolFreshTurns：省略=1（折叠投影默认开）；显式 0=关', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.defaults.toolFreshTurns).toBe(1);

    const off = await loadConfig(await writeConfig({
      ...FULL, defaults: { ...FULL.defaults, toolFreshTurns: 0 },
    }));
    expect(off.defaults.toolFreshTurns).toBe(0);
  });

  it('crawl.session：省略=开；显式 false 才关（浏览态是缺省行为，关掉要用户主动负责）', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.crawlSession).toBe(true);
    const off = await loadConfig(await writeConfig({ ...FULL, crawl: { robots: 'respect', session: false } }));
    expect(off.crawlSession).toBe(false);
  });

  it('network.proxy：省略=直连；http(s) 绝对 URL 收下；socks 与碎片串装载期拒', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.networkProxy).toBeUndefined();

    const viaHttp = await loadConfig(await writeConfig({ ...FULL, network: { proxy: 'http://127.0.0.1:7897' } }));
    expect(viaHttp.networkProxy).toBe('http://127.0.0.1:7897');

    // socks 会被 Node fetch 静默忽略：宁在装载期拒，不要同一配置两条链路一半生效一半不生效。
    await expect(loadConfig(await writeConfig({ ...FULL, network: { proxy: 'socks5://127.0.0.1:7897' } })))
      .rejects.toThrow(/proxy/);
    await expect(loadConfig(await writeConfig({ ...FULL, network: { proxy: '127.0.0.1:7897' } })))
      .rejects.toThrow(/proxy/);
  });

  it('defaults.toolTimeoutMs：省略=600000（十分钟兜底）；显式 0=不限', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.defaults.toolTimeoutMs).toBe(600_000);
    const off = await loadConfig(await writeConfig({
      ...FULL, defaults: { ...FULL.defaults, toolTimeoutMs: 0 },
    }));
    expect(off.defaults.toolTimeoutMs).toBe(0);
  });

  it('defaults.maxParallelTools：省略=8；显式可配；越界装载期拒绝', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.defaults.maxParallelTools).toBe(8);
    const custom = await loadConfig(await writeConfig({
      ...FULL, defaults: { ...FULL.defaults, maxParallelTools: 3 },
    }));
    expect(custom.defaults.maxParallelTools).toBe(3);
    await expect(loadConfig(await writeConfig({
      ...FULL, defaults: { ...FULL.defaults, maxParallelTools: 0 },
    }))).rejects.toThrow('不符合 schema');
    await expect(loadConfig(await writeConfig({
      ...FULL, defaults: { ...FULL.defaults, maxParallelTools: 65 },
    }))).rejects.toThrow('不符合 schema');
  });

  it('cache 块：省略=开启且取默认；enabled=false 则关', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.cache).toMatchObject({ enabled: true, ttlMs: 6 * 3_600_000, maxEntries: 500, maxBytes: 64 * 1024 * 1024 });
    expect(bare.cache.dir.endsWith('.cache/web')).toBe(true);

    const off = await loadConfig(await writeConfig({ ...FULL, cache: { enabled: false } }));
    expect(off.cache.enabled).toBe(false);

    const tuned = await loadConfig(await writeConfig({ ...FULL, cache: { enabled: true, ttlHours: 0.5, maxEntries: 9, maxMb: 1, dir: '.cache/tmp-x' } }));
    expect(tuned.cache).toMatchObject({ enabled: true, ttlMs: 1_800_000, maxEntries: 9, maxBytes: 1024 * 1024 });
    expect(tuned.cache.dir.endsWith('.cache/tmp-x')).toBe(true);
  });

  it('bench 块：省略取缺省（按 60 秒启动预检校准）；显式覆盖透传；model 未配时键缺席', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.bench).toEqual({ profile: 'bench', platformLimitMs: 60_000, toolResultReserveMs: 8_000, budgetMs: 52_000, toolCapMs: 12_000, maxWebFetchCalls: 6, maxWebSearchCalls: 12, providerIndex: 0, finalizeReserveMs: 4_000, persist: true, persistDir: 'bench-runs' });

    const tuned = await loadConfig(await writeConfig({
      ...FULL,
      bench: { profile: 'bench', model: 'm-x', budgetMs: 60_000, toolCapMs: 5_000, maxWebFetchCalls: 3, supportsTools: false, supportsVision: true },
    }));
    expect(tuned.bench).toEqual({
      profile: 'bench', model: 'm-x', budgetMs: 60_000, toolCapMs: 5_000, maxWebFetchCalls: 3, maxWebSearchCalls: 12, supportsTools: false, supportsVision: true, providerIndex: 0, platformLimitMs: 60_000, toolResultReserveMs: 8_000, finalizeReserveMs: 4_000, persist: true, persistDir: 'bench-runs',
    });
  });

  it('检索兜底链：order 省略取缺序，serperKey 未填时键缺席（缺省写在配置层，不埋在工具里）', async () => {
    const bare = await loadConfig(await writeConfig(FULL));
    expect(bare.searchOrder).toEqual(['serper', 'tavily', 'duckduckgo']);
    expect(bare.searchKeys).toEqual({ tavily: 'tvly-test' });

    const tuned = await loadConfig(await writeConfig({
      ...FULL, search: { keys: { serper: 'sp-1' }, order: ['tavily', 'duckduckgo'] },
    }));
    expect(tuned.searchKeys).toEqual({ serper: 'sp-1' });
    expect(tuned.searchOrder).toEqual(['tavily', 'duckduckgo']);
  });

  it('缓存单位换算的四个函数互为逆运算，且装载结果与它们一致', async () => {
    // 装载层与面板设置页共用这组函数：这里钉住换算本身，面板就无从漂移。
    expect(hoursToMs(6)).toBe(21_600_000);
    expect(mbToBytes(64)).toBe(64 * 1024 * 1024);
    expect(msToHours(hoursToMs(6))).toBe(6);
    expect(bytesToMb(mbToBytes(64))).toBe(64);
    // 0.1 小时的展示粒度不该把非整小时抹平成 0
    expect(msToHours(hoursToMs(0.5))).toBe(0.5);
    const loaded = await loadConfig(await writeConfig({ ...FULL, cache: { enabled: true, ttlHours: 3, maxMb: 8, maxEntries: 5, dir: '.cache/x' } }));
    expect(loaded.cache.ttlMs).toBe(hoursToMs(3));
    expect(loaded.cache.maxBytes).toBe(mbToBytes(8));
  });

  it('defaultConfigCandidates：工作目录优先、仓根兜底、同址去重', () => {
    // bench 每题在临时目录启动：没有仓根兜底就连配置都读不到（这条顺序是评测线的前置）。
    expect(defaultConfigCandidates('/tmp/task-7', '/repo'))
      .toEqual(['/tmp/task-7/config.json', '/repo/config.json']);
    expect(defaultConfigCandidates('/repo', '/repo')).toEqual(['/repo/config.json']);
  });
});

describe('createLLMProvider（方言与兜底在工厂层）', () => {
  it('未知方言报错带合法清单', () => {
    expect(() => createLLMProvider({ type: 'unknown', baseUrl: 'http://x', model: 'm', apiKey: 'k', supportsVision: false, supportsTools: true, cacheControl: false }))
      .toThrow('接口方言');
  });

  it('三种方言各自可构造；supportsTools=false 时包装饰器（model 仍透出）', () => {
    for (const type of ['openai-chat', 'anthropic', 'gemini']) {
      const p = createLLMProvider({ type, baseUrl: 'https://x.test', model: 'm', apiKey: 'k', supportsVision: false, supportsTools: true, cacheControl: false });
      expect(p.model).toBe('m');
    }
    const wrapped = createLLMProvider({ type: 'openai-chat', baseUrl: 'https://x.test', model: 'm', apiKey: 'k', supportsVision: false, supportsTools: false, cacheControl: false });
    expect(wrapped.model).toBe('m');
    expect(wrapped.constructor.name).toBe('TextToolProtocolProvider');
  });
});
