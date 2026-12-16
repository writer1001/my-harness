import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ProxyUnavailableError, proxyLabel, selectBenchProxy, selectProxySource } from '../src/bench/proxy.js';

/**
 * 回归：运行时代理 API 缺失（Node 24 之前）时，出口选择必须服从 policy，
 * 而不是在 try 外先抛错、绕过"显式允许直连"的兜底。
 * 不依赖真实 Node 版本——用可配置属性描述符把 API 摘掉再还原。
 */
const ENV_KEYS = [
  'https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY',
  'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY',
] as const;
const savedEnv = new Map<string, string | undefined>();
for (const key of ENV_KEYS) {savedEnv.set(key, process.env[key]);}

const descriptor = Object.getOwnPropertyDescriptor(http, 'setGlobalProxyFromEnv');
const hideInstall = (): void => {
  Object.defineProperty(http, 'setGlobalProxyFromEnv', { value: undefined, configurable: true, writable: true });
};
const restoreInstall = (): void => {
  if (descriptor !== undefined) {
    Object.defineProperty(http, 'setGlobalProxyFromEnv', descriptor);
  } else {
    Reflect.deleteProperty(http, 'setGlobalProxyFromEnv');
  }
};

afterEach(() => {
  restoreInstall();
  for (const [key, value] of savedEnv) {
    if (value === undefined) {delete process.env[key];} else {process.env[key] = value;}
  }
});

describe('selectBenchProxy：运行时代理 API 缺失时仍按 policy 分流', () => {
  it('policy=direct：降级为直连并清掉代理环境变量', async () => {
    hideInstall();
    process.env.HTTPS_PROXY = 'https://127.0.0.1:1';
    // 环境与配置是同一个串 → 判为本地残留，走 config 政策（可绕开），而不是平台代理的强制路径。
    const result = await selectBenchProxy('https://127.0.0.1:1', 'direct', [], new AbortController().signal);
    expect(result).toEqual({ egress: 'direct', source: 'config' });
    expect(process.env.HTTPS_PROXY).toBeUndefined();
    expect(process.env.NODE_USE_ENV_PROXY).toBeUndefined();
  });

  it('policy=fail：保持 fail-closed，抛出可读的预检错误', async () => {
    hideInstall();
    await expect(selectBenchProxy('https://127.0.0.1:1', 'fail', [], new AbortController().signal))
      .rejects.toBeInstanceOf(ProxyUnavailableError);
  });

  it('未配置代理：与 API 是否存在无关，直接 none', async () => {
    hideInstall();
    for (const key of ENV_KEYS) {delete process.env[key];}
    expect(await selectBenchProxy(undefined, 'direct', [], new AbortController().signal)).toEqual({ egress: 'none', source: 'none' });
  });
});

/**
 * 启动预检的硬要求："仅通过代理完成一次平台模型调用并返回合规输出后，才能通过启动预检；
 * 代理无法检查未经过它的直连"。上一版把默认取信顺序写成 configured ?? env，又允许降级时
 * 删光环境代理——于是 Runner 注入的代理被我本机的死代理盖住并清除，平台看不见那次调用。
 * 这几条钉的是新规矩。
 */
describe('selectBenchProxy：Runner 注入的代理不可被绕开', () => {
  it('环境代理与配置代理不同：环境优先，且原封不动继承', async () => {
    process.env.HTTPS_PROXY = 'http://runner:secret-cred@proxy.internal:8080';
    process.env.NO_PROXY = 'localhost,127.0.0.1';
    const before = process.env.HTTPS_PROXY;
    const result = await selectBenchProxy('http://172.17.176.1:7897', 'direct', ['api.deepseek.com'], new AbortController().signal);
    expect(result.egress).toBe('proxy');
    expect(result.source).toBe('env');
    expect(result.proxy).toBe(before);
    // 不删键、不改 NO_PROXY、不把平台主机塞进 bypass（环境路径根本不读这个名单）。
    expect(process.env.HTTPS_PROXY).toBe(before);
    expect(process.env.NO_PROXY).toBe('localhost,127.0.0.1');
  });

  it('环境代理存在时，配置里那个死代理不再参与选择（也不会因它失败而降级直连）', async () => {
    process.env.HTTP_PROXY = 'http://proxy.internal:8080';
    // 配置项故意写一个连不上的地址：旧版会选它 → 预检失败 → 降级直连 → 违约。
    const result = await selectBenchProxy('http://127.0.0.1:9', 'direct', [], new AbortController().signal);
    expect(result).toEqual({ proxy: 'http://proxy.internal:8080', egress: 'proxy', source: 'env' });
    expect(process.env.HTTP_PROXY).toBe('http://proxy.internal:8080');
  });

  it('日志只念主机端口，不念带凭据的完整代理地址', async () => {
    const label = proxyLabel('http://user:pass@proxy.internal:8080');
    expect(label).not.toContain('pass');
    expect(label).not.toContain('user');
    expect(label).toBe('http://proxy.internal:8080');
  });
});

/**
 * 来源判定是纯函数，`dsh doctor` 与实际出口共用它——判错一次两边同时错。
 * 最该钉的是"只有 config"那一支：inherited 缺席时不得判成 env，否则本机配置
 * 被当成平台注入（env 一支不许降级），一个死代理就能把整场跑分锁住。
 */
describe('selectProxySource：env / config / none 三态', () => {
  const bare = (): void => {for (const key of ENV_KEYS) {delete process.env[key];}};

  it('只有环境变量：判 env，并把实际地址交出去', () => {
    bare();
    process.env.HTTPS_PROXY = 'http://proxy.internal:8080';
    expect(selectProxySource(undefined)).toEqual({ proxy: 'http://proxy.internal:8080', source: 'env', inherited: 'http://proxy.internal:8080' });
  });

  it('只有配置：判 config（env 那一支不许降级，误判会锁死本机调试）', () => {
    bare();
    expect(selectProxySource('http://127.0.0.1:9')).toEqual({ proxy: 'http://127.0.0.1:9', source: 'config', configured: 'http://127.0.0.1:9' });
  });

  it('两者都有且不同：env 胜出，两路都报出来供冲突提示', () => {
    bare();
    process.env.HTTP_PROXY = 'http://proxy.internal:8080';
    expect(selectProxySource('http://127.0.0.1:9')).toEqual({
      proxy: 'http://proxy.internal:8080', source: 'env', inherited: 'http://proxy.internal:8080', configured: 'http://127.0.0.1:9',
    });
  });

  it('两者同串：按 config 处理（本机 shell 残留），降级政策仍可用', () => {
    bare();
    process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
    expect(selectProxySource('http://127.0.0.1:9')).toEqual({
      proxy: 'http://127.0.0.1:9', source: 'config', inherited: 'http://127.0.0.1:9', configured: 'http://127.0.0.1:9',
    });
  });

  it('两者皆无（或只有空串）：判 none', () => {
    bare();
    process.env.HTTPS_PROXY = '   ';
    expect(selectProxySource(undefined)).toEqual({ source: 'none' });
  });
});
