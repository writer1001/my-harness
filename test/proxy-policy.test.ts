import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ProxyUnavailableError, selectBenchProxy } from '../src/bench/proxy.js';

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
    const result = await selectBenchProxy('https://127.0.0.1:1', 'direct', [], new AbortController().signal);
    expect(result).toEqual({ egress: 'direct' });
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
    expect(await selectBenchProxy(undefined, 'direct', [], new AbortController().signal)).toEqual({ egress: 'none' });
  });
});
