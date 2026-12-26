/**
 * config-save.test.ts —— 面板配置回写的三条硬规矩
 *
 * 面板是写用户 config.json 的唯一入口，那里既有注释也有真实密钥。回写必须做到：
 * 未触字段逐字节不动、清空可选字段=删键而不是写空串（下次加载必爆）、空壳父对象不留噪声。
 * 这三条从前只在浏览器里手动验过，这里钉住。
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveConfig } from '../../src/panel/api.js';
import { parse as parseJsonc } from 'jsonc-parser';

const created: string[] = [];

async function cfg(initial: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-cfgsave-'));
  created.push(dir);
  const path = join(dir, 'config.json');
  await writeFile(path, initial, 'utf8');
  return path;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const BASE = '{\n  // 密钥行注释必须原样保留\n  "llmProviders": [{ "type": "openai-chat", "baseUrl": "https://x.test", "model": "m", "apiKey": "sk-KEEP" }],\n  "defaults": { "maxTurns": 2, "temperature": 0, "topP": 1, "maxTokens": 64 },\n  "profile": "spider"\n}\n';

describe('saveConfig 的 network.proxy', () => {
  it('写入：新增 network 块，注释与既有字段逐字不动', async () => {
    const path = await cfg(BASE);
    const r = await saveConfig({ configPath: path }, { 'network.proxy': 'http://127.0.0.1:7897' });
    expect(r.ok).toBe(true);
    const text = await readFile(path, 'utf8');
    expect(text).toContain('// 密钥行注释必须原样保留');
    expect(text).toContain('"apiKey": "sk-KEEP"');
    expect(parseJsonc(text)).toMatchObject({ network: { proxy: 'http://127.0.0.1:7897' } });
    // 原有键一个不少（局部修补而非重写整份）
    expect(parseJsonc(text).profile).toBe('spider');
  });

  it('清空：删键，且不留下空的 network 壳（免得给用户添一次无意义 diff）', async () => {
    const path = await cfg(BASE.replace('"profile": "spider"', '"profile": "spider",\n  "network": { "proxy": "http://127.0.0.1:7897" }'));
    const r = await saveConfig({ configPath: path }, { 'network.proxy': '' });
    expect(r.ok).toBe(true);
    const text = await readFile(path, 'utf8');
    const doc = parseJsonc(text);
    expect(doc.network).toBeUndefined();
    expect(text).not.toContain('network');
    expect(text).toContain('// 密钥行注释必须原样保留');
  });

  it('末键带行尾注释时新增键：注释不得被挤到新块上（实测过的真实现场）', async () => {
    const path = await cfg('{\n  "profile": "spider",\n  "traceDir": "traces",   // trace 落盘目录\n}\n');
    const r = await saveConfig({ configPath: path }, { 'network.proxy': 'http://127.0.0.1:7897' });
    expect(r.ok).toBe(true);
    const text = await readFile(path, 'utf8');
    const lines = text.split('\n');
    const traceLine = lines.find((l) => l.includes('"traceDir"')) ?? '';
    const netLine = lines.find((l) => l.includes('"network"')) ?? '';
    expect(traceLine).toContain('// trace 落盘目录');
    expect(netLine).not.toContain('// trace 落盘目录');
    // 新块自身的收尾括号也不能担注释
    const closing = lines.slice(lines.indexOf(netLine), lines.indexOf(netLine) + 4).find((l) => /^\s*\}/.test(l)) ?? '';
    expect(closing).not.toContain('//');
    expect(parseJsonc(text)).toMatchObject({ traceDir: 'traces', network: { proxy: 'http://127.0.0.1:7897' } });
  });

  it('非法值整单拒：socks 与碎片串都不落盘', async () => {
    const path = await cfg(BASE);
    const before = await readFile(path, 'utf8');
    for (const bad of ['socks5://127.0.0.1:7897', '127.0.0.1:7897', 'not a url']) {
      const r = await saveConfig({ configPath: path }, { 'network.proxy': bad });
      expect(r.ok, bad).toBe(false);
    }
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  it('多字段一次提交：任一非法则整单不写（不留半套修改）', async () => {
    const path = await cfg(BASE);
    const before = await readFile(path, 'utf8');
    const r = await saveConfig({ configPath: path }, {
      'network.proxy': 'http://127.0.0.1:7897', 'defaults.maxTurns': '0',
    });
    expect(r.ok).toBe(false);
    expect(await readFile(path, 'utf8')).toBe(before);
  });
});
