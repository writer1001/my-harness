/**
 * doctor.test.ts —— 适配器自检的判定与无副作用
 *
 * 要钉的不是"能不能跑"，而是**哪些情况被判定成阻断**：`dsh doctor` 存在的意义就是在开跑前
 * 把静默失效说出来。真实网络在测试里复现不了"代理不在线"与"模型名不在清单"，因此走
 * collectDoctorChecks 的依赖注入口；root 指向临时目录，绝不碰仓库真实的 traces/ 与 output/。
 *
 * 最后一条是纪律测试：诊断命令必须只读——跑完自检，临时目录里不该多出任何文件
 * （探针若用"写一个临时文件再删"实现，中断时就会留下垃圾，且违背自我声明）。
 */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectDoctorChecks, renderChecks, type DoctorCheck } from '../src/cli/doctor.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

interface FixtureOptions {
  readonly tools?: readonly string[];
  readonly budgetMs?: number;
  readonly platformLimitMs?: number;
  readonly proxy?: string;
  readonly manifestLines?: number;
  readonly strayFiles?: number;
}

async function fixture(options: FixtureOptions = {}): Promise<{ root: string; configPath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'myharness-doctor-'));
  roots.push(root);
  const traceDir = join(root, 'traces');
  const cacheDir = join(root, '.cache/web');
  await mkdir(join(root, 'profiles'), { recursive: true });
  await mkdir(traceDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await mkdir(join(root, 'output'), { recursive: true });

  await writeFile(join(root, 'profiles', 'selftest.json'), JSON.stringify({
    systemPrompt: '自检用角色', tools: options.tools ?? ['web-fetch', 'file-read'],
  }), 'utf8');

  // 账本：写了 N 行在册文件；strayFiles 个盘上有、账上无名的文件。
  const lines: string[] = [];
  for (let i = 0; i < (options.manifestLines ?? 1); i += 1) {
    const rel = `output/listed-${i}.md`;
    await writeFile(join(root, rel), '在册', 'utf8');
    lines.push(JSON.stringify({ at: '2026-01-01T00:00:00.000Z', via: 'file-write', url: 'write://a', path: rel, bytes: 2, kind: 'text' }));
  }
  for (let i = 0; i < (options.strayFiles ?? 0); i += 1) {
    await writeFile(join(root, 'output', `stray-${i}.txt`), '未入账', 'utf8');
  }
  await writeFile(join(root, 'output', 'manifest.jsonl'), lines.length === 0 ? '' : `${lines.join('\n')}\n`, 'utf8');

  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({
    llmProviders: [{ type: 'openai-chat', baseUrl: 'http://gateway.invalid/v1', model: 'm-used', apiKey: 'sk-test' }],
    defaults: { maxTurns: 4, temperature: 0.2, topP: 1, maxTokens: 1024 },
    search: { apiKey: 'tvly-fake' },
    profile: 'selftest',
    traceDir,
    cache: { enabled: true, ttlHours: 6, maxEntries: 20, maxMb: 1, dir: '.cache/web' },
    ...(options.proxy !== undefined ? { network: { proxy: options.proxy } } : {}),
    bench: { budgetMs: options.budgetMs ?? 168_000, platformLimitMs: options.platformLimitMs ?? 180_000 },
  }), 'utf8');
  return { root, configPath };
}

const find = (checks: readonly DoctorCheck[], name: string): DoctorCheck => {
  const hit = checks.find((c) => c.name === name);
  if (hit === undefined) {throw new Error(`缺少检查项 ${name}：${checks.map((c) => c.name).join(', ')}`);}
  return hit;
};

describe('collectDoctorChecks（判定）', () => {
  it('一切就绪时没有阻断项', async () => {
    const { root, configPath } = await fixture();
    const checks = await collectDoctorChecks(configPath, {
      root,
      probe: async () => ({ names: ['m-used', 'm-other'] }),
    });
    expect(checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(find(checks, '装载与校验').status).toBe('ok');
    expect(find(checks, '出站代理').fact).toContain('直连');
    expect(find(checks, '#0 openai-chat').fact).toContain('含在用名 m-used');
  });

  it('代理预检失败 = 阻断，且说清代价（真实 IP 或 fail 取向）', async () => {
    const { root, configPath } = await fixture({ proxy: 'http://127.0.0.1:9' });
    const checks = await collectDoctorChecks(configPath, {
      root,
      probe: async () => ({ names: ['m-used'] }),
      probeProxy: async () => {throw new Error('connect ECONNREFUSED 127.0.0.1:9');},
    });
    const proxy = find(checks, '出站代理');
    expect(proxy.status).toBe('fail');
    expect(proxy.fact).toContain('ECONNREFUSED');
    expect(proxy.fix).toContain('真实 IP');
  });

  it('模型名不在端点清单里 = 需注意（这正是跑分前最该知道的错）', async () => {
    const { root, configPath } = await fixture();
    const checks = await collectDoctorChecks(configPath, { root, probe: async () => ({ names: ['m-someone-else'] }) });
    const backend = find(checks, '#0 openai-chat');
    expect(backend.status).toBe('warn');
    expect(backend.fact).toContain('不含在用名 m-used');
    expect(backend.fix).toContain('model');
  });

  it('后端不可达 = 阻断（清单端点取不到）', async () => {
    const { root, configPath } = await fixture();
    const checks = await collectDoctorChecks(configPath, { root, probe: async () => ({ error: 'fetch failed' }) });
    expect(find(checks, '#0 openai-chat').status).toBe('fail');
  });

  it('本地预算不小于平台硬限 = 阻断（第一版评测全错的根因）', async () => {
    const { root, configPath } = await fixture({ budgetMs: 200_000, platformLimitMs: 180_000 });
    const checks = await collectDoctorChecks(configPath, { root, probe: async () => ({ names: ['m-used'] }) });
    const budget = find(checks, '评测预算');
    expect(budget.status).toBe('fail');
    expect(budget.fact).toContain('余量 -20000ms');
    expect(budget.fix).toContain('budgetMs');
  });

  it('角色文件里的未登记工具名 = 需注意，并说明投影会保守处理', async () => {
    const { root, configPath } = await fixture({ tools: ['web-fetch', 'made-up-tool'] });
    const checks = await collectDoctorChecks(configPath, { root, probe: async () => ({ names: ['m-used'] }) });
    const profile = find(checks, '角色工具面');
    expect(profile.status).toBe('warn');
    expect(profile.fact).toContain('made-up-tool');
    expect(profile.fix).toContain('取不回来');
  });

  it('产物账实漂移 = 需注意，出路指向 prune --orphans 预览', async () => {
    const { root, configPath } = await fixture({ manifestLines: 1, strayFiles: 2 });
    const checks = await collectDoctorChecks(configPath, { root, probe: async () => ({ names: ['m-used'] }) });
    const audit = find(checks, '产物账实');
    expect(audit.status).toBe('warn');
    expect(audit.fact).toContain('未入账 2');
    expect(audit.fix).toContain('prune --orphans');
  });

  it('配置读不到时其余检查继续（一次看全，不是首错即停）', async () => {
    const { root } = await fixture();
    const checks = await collectDoctorChecks(join(root, 'no-such-config.json'), { root, probe: async () => ({ names: [] }) });
    expect(find(checks, '装载与校验').status).toBe('fail');
    expect(checks.some((c) => c.name === '产物账实')).toBe(true);
    expect(checks.some((c) => c.name === 'yt-dlp')).toBe(true);
  });

  it('模型名不符时把清单里真有什么说出来（否则用户还得自己去 curl）', async () => {
    const { root, configPath } = await fixture();
    const checks = await collectDoctorChecks(configPath, { root, probe: async () => ({ names: ['deepseek-reasoner', 'deepseek-chat-v2'] }) });
    const backend = find(checks, '#0 openai-chat');
    expect(backend.fact).toContain('清单给出 deepseek-reasoner, deepseek-chat-v2');
    expect(backend.fix).toContain('http://gateway.invalid/v1');
  });

  it('正常项一律不带"怎么办"（挂上去会把注意力抓错地方）', async () => {
    const { root, configPath } = await fixture();
    const checks = await collectDoctorChecks(configPath, { root, probe: async () => ({ names: ['m-used'] }) });
    const offenders = checks.filter((c) => c.status === 'ok' && c.fix !== undefined).map((c) => c.name);
    expect(offenders, `这些正常项带了修法：${offenders.join(', ')}`).toEqual([]);
  });

  it('只读：跑完全套检查不在 root 下新增任何文件', async () => {
    const { root, configPath } = await fixture({ strayFiles: 1 });
    const before = await snapshot(root);
    await collectDoctorChecks(configPath, { root, probe: async () => ({ names: ['m-used'] }) });
    const after = await snapshot(root);
    expect(after).toEqual(before);
  });
});

describe('renderChecks（呈现）', () => {
  const checks: readonly DoctorCheck[] = [
    { group: '配置', name: '装载与校验', status: 'ok', fact: '角色 bench · 2 个后端' },
    { group: '出口', name: '出站代理', status: 'fail', fact: '预检失败', fix: '让代理可达' },
    { group: '后端', name: '#0 openai-chat', status: 'warn', fact: '清单不含在用名', fix: '核对模型名' },
  ];

  it('分组、状态计数与"怎么办"行都在，且不含 ANSI 控制码（非 TTY 下去色）', () => {
    const text = renderChecks(checks);
    expect(text).toContain('配置');
    expect(text).toContain('出口');
    expect(text).toContain('怎么办：让代理可达');
    expect(text).toContain('1 正常 · 1 需注意 · 1 阻断');
    // eslint-disable-next-line no-control-regex
    expect(/\u001b\[/.test(text)).toBe(false);
  });

  it('✓ ! ✗ 三种标记按状态出现', () => {
    const text = renderChecks(checks);
    expect(text).toMatch(/✓\s+装载与校验/);
    expect(text).toMatch(/✗\s+出站代理/);
    expect(text).toMatch(/!\s+#0 openai-chat/);
  });
});

/** 递归列出临时目录里的全部相对路径（用于证明自检不落盘）。 */
async function snapshot(root: string): Promise<readonly string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = dir.slice(root.length + 1) === '' ? entry.name : `${dir.slice(root.length + 1)}/${entry.name}`;
      if (entry.isDirectory()) {await walk(join(dir, entry.name)); continue;}
      out.push(`${rel}:${await readFile(join(dir, entry.name), 'utf8').then((s) => s.length, () => -1)}`);
    }
  }
  await walk(root);
  return out.sort();
}
