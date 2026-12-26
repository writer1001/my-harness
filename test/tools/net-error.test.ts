/**
 * net-error.test.ts —— 代理提示的判定边界
 *
 * 立起这个模块的实测现场是"代理挂了，连不需要代理的模型端点也一起 fetch failed"。
 * 所以最要紧的是**不误报**：服务端明确答复（401/429）、主动取消、自身超时时都不该甩锅给代理。
 * 环境变量的改动一律用 try/finally 复原，避免污染同批其它用例。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { annotateNetworkError, isConnectiveError, proxyActiveFromEnv, proxyHint } from '../../src/utils/net-error.js';

const KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'] as const;
const saved: Record<string, string | undefined> = {};
for (const key of KEYS) {saved[key] = process.env[key];}

afterEach(() => {
  for (const key of KEYS) {
    const value = saved[key];
    if (value === undefined) {delete process.env[key];}
    else {process.env[key] = value;}
  }
});

function withProxy(): void {
  process.env.HTTP_PROXY = 'http://127.0.0.1:59999';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:59999';
}

/** 造一条 fetch 风格的失败：message 笼统，真实原因在 cause。 */
function fetchFailed(code: string): Error {
  const error = new TypeError('fetch failed');
  Object.assign(error, { cause: Object.assign(new Error('connect econnrefused'), { code }) });
  return error;
}

describe('isConnectiveError', () => {
  it('连接层失败一律算数：没人监听、解析不到、连上被掐', () => {
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT']) {
      expect(isConnectiveError(fetchFailed(code)), code).toBe(true);
    }
    expect(isConnectiveError(new TypeError('fetch failed'))).toBe(true);
  });

  it('主动取消与自身超时不算——那是编排层自己要的结果', () => {
    const aborted = new Error('This operation was aborted');
    aborted.name = 'AbortError';
    const timed = new Error('The operation was aborted due to timeout');
    timed.name = 'TimeoutError';
    expect(isConnectiveError(aborted)).toBe(false);
    expect(isConnectiveError(timed)).toBe(false);
  });

  it('服务端明确答复不是连接问题，不许甩锅代理', () => {
    for (const message of ['HTTP 401 Unauthorized', 'HTTP 429 Too Many Requests', 'HTTP 500 Internal Server Error', 'Invalid arguments: url must be an absolute URL']) {
      expect(isConnectiveError(new Error(message)), message).toBe(false);
    }
  });
});

describe('proxyHint 与 annotateNetworkError', () => {
  it('未配代理时不给提示（否则等于凭空指认一个不存在的原因）', () => {
    for (const key of KEYS) {delete process.env[key];}
    expect(proxyActiveFromEnv()).toBe(false);
    expect(proxyHint(fetchFailed('ECONNREFUSED'))).toBeUndefined();
  });

  it('配了代理 + 连接类失败：给出地址与两条出路', () => {
    withProxy();
    expect(proxyActiveFromEnv()).toBe(true);
    const hint = proxyHint(fetchFailed('ECONNREFUSED'));
    expect(hint).toBeDefined();
    expect(hint).toContain('127.0.0.1:59999');
    expect(hint).toContain('NO_PROXY');
  });

  it('配了代理但失败与服务端答复有关：仍然不给提示', () => {
    withProxy();
    expect(proxyHint(new Error('HTTP 401 Unauthorized'))).toBeUndefined();
  });

  it('annotateNetworkError 就地补强且幂等', () => {
    withProxy();
    const error = fetchFailed('ECONNREFUSED');
    const once = annotateNetworkError(error);
    const twice = annotateNetworkError(once);
    expect(once).toBe(error);
    expect(twice.message).toBe(once.message);
    expect((twice.message.match(/出站代理/g) ?? []).length).toBe(1);
  });

  it('非 Error 抛出物原样返回，不炸', () => {
    withProxy();
    expect(annotateNetworkError('boom')).toBe('boom');
    expect(annotateNetworkError(undefined)).toBeUndefined();
  });

  it('proxyActiveFromEnv 认得全大小写与 all_proxy，空白不算已配', () => {
    for (const key of KEYS) {delete process.env[key];}
    expect(proxyActiveFromEnv({})).toBe(false);
    expect(proxyActiveFromEnv({ HTTPS_PROXY: '  ' })).toBe(false);
    expect(proxyActiveFromEnv({ https_proxy: 'http://x:1' })).toBe(true);
    expect(proxyActiveFromEnv({ ALL_PROXY: 'http://x:1' })).toBe(true);
  });
});
