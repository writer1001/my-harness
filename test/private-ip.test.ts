import { describe, expect, it } from 'vitest';
import { isPrivateHost, isPrivateTarget } from '../src/implementations/tools/support/private-ip.js';

describe('isPrivateHost', () => {
  it('拦截 loopback', () => {
    expect(isPrivateHost('127.0.0.1')).toBe(true);
    expect(isPrivateHost('localhost')).toBe(true);
    expect(isPrivateHost('::1')).toBe(true);
    expect(isPrivateHost('[::1]')).toBe(true);
  });

  it('拦截内网网段', () => {
    expect(isPrivateHost('10.0.0.5')).toBe(true);
    expect(isPrivateHost('172.16.3.2')).toBe(true);
    expect(isPrivateHost('192.168.1.1')).toBe(true);
    expect(isPrivateHost('169.254.10.10')).toBe(true);
  });

  it('放行公网地址', () => {
    expect(isPrivateHost('93.184.216.34')).toBe(false);
    expect(isPrivateHost('8.8.8.8')).toBe(false);
  });

  it('放行普通域名（不做 DNS 解析）', () => {
    expect(isPrivateHost('example.com')).toBe(false);
  });
});

describe('isPrivateTarget', () => {
  it('字面量私有地址直接拦截', async () => {
    expect(await isPrivateTarget('localhost')).toBe(true);
    expect(await isPrivateTarget('10.0.0.1')).toBe(true);
  });

  it('公网 IP 字面量放行（不查 DNS）', async () => {
    expect(await isPrivateTarget('93.184.216.34')).toBe(false);
  });

  it('域名解析失败返回 false（交 fetch 报错）', async () => {
    expect(await isPrivateTarget('nonexistent.invalid')).toBe(false);
  });
});
