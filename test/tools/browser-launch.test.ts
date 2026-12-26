/**
 * browser-launch.test.ts —— Chromium 启动参数里的代理处置
 *
 * 钉的起因是 12-16 跑分现场：Runner 注入的代理带认证凭据，browserLaunchOptions 原样递给
 * Chromium，web-render 三题三败、全部 ERR_INVALID_AUTH_CREDENTIALS。Chromium 不支持代理
 * 认证——带凭据的代理只能不递，改直连，且子进程环境里的代理键要一并清掉（Linux 上
 * Chromium 会读环境代理，留着等于换个入口再摔一次）。
 */
import { describe, expect, it } from 'vitest';
import { browserLaunchOptions, proxyHasCredentials } from '../../src/implementations/tools/support/browser-launch.js';

describe('proxyHasCredentials', () => {
  it('带 user:pass 即 true；无凭据或坏 URL 为 false', () => {
    expect(proxyHasCredentials('http://user:pass@127.0.0.1:9')).toBe(true);
    expect(proxyHasCredentials('http://user@127.0.0.1:9')).toBe(true);
    expect(proxyHasCredentials('http://127.0.0.1:9')).toBe(false);
    expect(proxyHasCredentials('not a url')).toBe(false);
  });
});

describe('browserLaunchOptions 的代理分档', () => {
  it('无凭据代理原样递给 Chromium，不动环境', () => {
    const options = browserLaunchOptions('http://proxy.example.test:8080');
    expect(options.proxy?.server).toBe('http://proxy.example.test:8080');
    expect(options.env).toBeUndefined();
  });

  it('带凭据代理不递，且子进程环境清掉代理键、保留其它键', () => {
    const saved = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = 'http://runner:secret@127.0.0.1:9';
    try {
      const options = browserLaunchOptions('http://runner:secret@127.0.0.1:9');
      expect(options.proxy).toBeUndefined();
      expect(options.env?.HTTP_PROXY).toBeUndefined();
      expect(options.env?.no_proxy).toBeUndefined();
      expect(options.env?.PATH).toBe(process.env.PATH); // 其它环境键原样保留
    } finally {
      if (saved === undefined) {delete process.env.HTTP_PROXY;} else {process.env.HTTP_PROXY = saved;}
    }
  });

  it('无代理时不带 proxy 也不动环境', () => {
    const options = browserLaunchOptions(undefined);
    expect(options.proxy).toBeUndefined();
    expect(options.env).toBeUndefined();
  });
});
