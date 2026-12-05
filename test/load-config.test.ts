import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/loader.js';
import { createLLMProvider } from '../src/implementations/llm/index.js';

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
  llmProviders: [{ type: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'sk-x' }],
  defaults: { maxTurns: 10, temperature: 0.7, topP: 1, maxTokens: 4096 },
  search: { apiKey: 'tvly-test' },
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

  it('完整配置正常加载', async () => {
    const path = await writeConfig(FULL);
    const config = await loadConfig(path);
    expect(config.llmProviders[0]?.baseUrl).toBe('https://api.deepseek.com');
    expect(config.llmProviders[0]?.model).toBe('deepseek-chat');
    expect(config.defaults.maxTurns).toBe(10);
    expect(config.profile).toBe('spider');
    expect(config.traceDir).toBe('traces');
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
        { type: 'deepseek', baseUrl: 'https://a', model: 'chat', apiKey: 'k' },
        { type: 'modelscope', baseUrl: 'https://b', model: 'vl', apiKey: 'k', supportsVision: true },
      ],
    });
    const config = await loadConfig(path);
    expect(config.llmProviders[0]?.supportsVision).toBe(false);
    expect(config.llmProviders[1]?.supportsVision).toBe(true);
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
});

describe('createLLMProvider（未知 type 校验在工厂层）', () => {
  it('未知 provider type 报错', () => {
    expect(() => createLLMProvider({ type: 'unknown', baseUrl: 'http://x', model: 'm', apiKey: 'k' }))
      .toThrow('尚未支持');
  });
});
