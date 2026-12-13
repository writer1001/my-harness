import { describe, expect, it, vi } from 'vitest';
import { isPrivateHost, isPrivateTarget } from '../src/implementations/tools/support/private-ip.js';
import { proxyActiveFromEnv } from '../src/utils/net-error.js';

describe('非常规 IPv4 写法由 URL 解析归一（配代理跳过 DNS 也不放松字面量）', () => {
  it('URL 解析把这些写法统一成点分四段，因此本层只需认标准形式', async () => {
    for (const [raw, want] of [['http://2130706433/', '127.0.0.1'], ['http://127.1/', '127.0.0.1'],
      ['http://0x7f000001/', '127.0.0.1'], ['http://0177.0.0.1/', '127.0.0.1'],
      ['http://[::ffff:127.0.0.1]/', '[::ffff:7f00:1]']] as const) {
      const host = new URL(raw).hostname;
      expect(host, raw).toBe(want);
      // 走代理时跳过域名解析，但归一后的字面量照样被拦——这正是"只跳 DNS 不跳判定"的含义。
      expect(await isPrivateTarget(host, { viaProxy: true }), `${raw} → ${host}`).toBe(true);
    }
  });
});

describe('isPrivateHost', () => {
  it('拦截 loopback', () => {
    expect(isPrivateHost('127.0.0.1')).toBe(true);
    expect(isPrivateHost('localhost')).toBe(true);
    expect(isPrivateHost('::1')).toBe(true);
    expect(isPrivateHost('[::1]')).toBe(true);
  });

  it('拦截 IPv6 壳内嵌 IPv4 的换皮写法（漏洞回归：只看前缀会判成公网）', () => {
    expect(isPrivateHost('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateHost('[::ffff:127.0.0.1]')).toBe(true);  // URL.hostname 带方括号
    expect(isPrivateHost('0:0:0:0:0:ffff:7f00:1')).toBe(true);  // 全展开的十六进制段
    expect(isPrivateHost('::ffff:7f00:1')).toBe(true);
    expect(isPrivateHost('::127.0.0.1')).toBe(true);        // 早期 IPv4-兼容格式
    expect(isPrivateHost('::ffff:10.1.2.3')).toBe(true);
    expect(isPrivateHost('::ffff:192.168.0.1')).toBe(true);
    // 公网内嵌必须继续放行，不能顺手把判定扩成"凡 v6 皆内网"
    expect(isPrivateHost('::ffff:8.8.8.8')).toBe(false);
    expect(isPrivateHost('2001:4860:4860::8888')).toBe(false);
  });

  it('隧道封装也拆回 v4 再判（6to4 / Teredo）', () => {
    // 6to4：2002 前缀后的 32 位就是内嵌 v4
    expect(isPrivateHost('2002:7f00:1::')).toBe(true);          // 藏 127.0.0.1
    expect(isPrivateHost('2002:0a00:0001::1')).toBe(true);      // 藏 10.0.0.1
    expect(isPrivateHost('2002:0808:0808::')).toBe(false);      // 藏 8.8.8.8，继续放行
    // Teredo：服务端在第三四段；客户端按位取反存在第五六段，两段都得拆
    expect(isPrivateHost('2001:0000:7f00:0001:ffff:ffff:8000:1')).toBe(true);   // 服务端 127.0.0.1
    expect(isPrivateHost('2001:0000:0808:0808:f5ff:fffe:8000:1')).toBe(true);   // 客户端取反回 10.0.0.1
    expect(isPrivateHost('2001:0000:0808:0808:fefd:fcbc:8000:1')).toBe(false);  // 服务端与客户端（1.2.3.4）均公网
  });

  it('NAT64 前缀拆回 v4 再判（回归：首组非零，"头部全零"那类判据永远碰不到它）', () => {
    // 64:ff9b::/96 把 v4 原样放在末两段：不拆就等于让 127.0.0.1 穿着公网外壳过关。
    expect(isPrivateHost('64:ff9b::127.0.0.1')).toBe(true);
    expect(isPrivateHost('[64:ff9b::127.0.0.1]')).toBe(true);
    expect(isPrivateHost('64:ff9b::7f00:1')).toBe(true);            // 同一地址的十六进制段写法
    expect(isPrivateHost('64:ff9b::0a01:0203')).toBe(true);         // 藏 10.1.2.3
    expect(isPrivateHost('64:ff9b::c0a8:1')).toBe(true);            // 藏 192.168.0.1
    expect(isPrivateHost('64:ff9b::808:808')).toBe(false);          // 藏 8.8.8.8，继续放行
    expect(isPrivateHost('64:ff9b:1::127.0.0.1')).toBe(false);      // 非标准前缀（第 3–4 组非零）不误伤
  });

  it('补拦 CGNAT 与 this-host 段；zone 编号不影响链路局部判定', () => {
    expect(isPrivateHost('100.64.0.1')).toBe(true);        // 运营商级 NAT，云元数据常在此
    expect(isPrivateHost('100.127.255.255')).toBe(true);
    expect(isPrivateHost('100.128.0.1')).toBe(false);      // /10 之外仍是公网
    expect(isPrivateHost('0.1.2.3')).toBe(true);           // Linux 上 0/8 语义偏本机
    expect(isPrivateHost('fe80::1%eth0')).toBe(true);      // 带接口编号的链路局部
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
    expect(await isPrivateTarget('[::ffff:127.0.0.1]')).toBe(true);  // 字面量层就拦下，不进 DNS
  });

  it('公网 IP 字面量放行（不查 DNS）', async () => {
    expect(await isPrivateTarget('93.184.216.34')).toBe(false);
  });

  it('域名解析失败返回 false（交 fetch 报错）', async () => {
    expect(await isPrivateTarget('nonexistent.invalid')).toBe(false);
  });
});

// 域名解析拦截要 mock dns 才能离线钉死：doMock + 动态 import，每次拿新模块实例。
describe('isPrivateTarget 域名解析拦截', () => {
  async function withLookup(addresses: readonly { address: string; family: number }[]) {
    vi.resetModules();
    vi.doMock('node:dns/promises', () => ({ lookup: async () => addresses }));
    const mod = await import('../src/implementations/tools/support/private-ip.js');
    vi.doUnmock('node:dns/promises');
    return mod;
  }

  it('域名解析到内网地址 → 判私有', async () => {
    const { isPrivateTarget: target } = await withLookup([{ address: '10.1.2.3', family: 4 }]);
    expect(await target('internal.test')).toBe(true);
  });

  it('解析结果里混着 IPv6 映射内网 → 同样拦', async () => {
    const { isPrivateTarget: target } = await withLookup([{ address: '::ffff:127.0.0.1', family: 6 }]);
    expect(await target('tricky.test')).toBe(true);
  });

  it('多条解析任一命中即拦；全公网则放行', async () => {
    const mix = await withLookup([{ address: '93.184.216.34', family: 4 }, { address: '192.168.1.5', family: 4 }]);
    expect(await mix.isPrivateTarget('mix.test')).toBe(true);
    const clean = await withLookup([{ address: '93.184.216.34', family: 4 }, { address: '142.250.0.1', family: 4 }]);
    expect(await clean.isPrivateTarget('clean.test')).toBe(false);
  });
});

describe('走代理时的判定退化（实测现场：污染 DNS 把 youtube/google 返到保留段）', () => {
  const poisoned = { resolve: async () => ['157.240.7.20', '127.0.0.1'] };

  it('viaProxy=true 时不再拿解析结果当证据（否则境外站全体被误杀）', async () => {
    expect(await isPrivateTarget('blocked-overseas.test', { viaProxy: true, ...poisoned })).toBe(false);
    // 同一输入不开代理则仍拦：退化只关"解析结果"这一层，不是关掉闸门
    expect(await isPrivateTarget('blocked-overseas.test', poisoned)).toBe(true);
  });

  it('字面量一层不动：代理开着也拦得住回环/内网/元数据地址与换皮写法', async () => {
    for (const host of ['127.0.0.1', 'localhost', 'api.localhost', '169.254.169.254', '192.168.1.1', '10.0.0.1', '[::ffff:127.0.0.1]', '[::1]', '[64:ff9b::127.0.0.1]']) {
      expect(await isPrivateTarget(host, { viaProxy: true, ...poisoned }), host).toBe(true);
    }
  });

  it('公网 IP 字面量依旧放行（不查 DNS）', async () => {
    expect(await isPrivateTarget('93.184.216.34', { viaProxy: true, ...poisoned })).toBe(false);
    expect(await isPrivateTarget('93.184.216.34', poisoned)).toBe(false);
  });

  it('proxyActiveFromEnv 认 Node 实际取信的那组变量', () => {
    expect(proxyActiveFromEnv({})).toBe(false);
    expect(proxyActiveFromEnv({ HTTPS_PROXY: '  ' })).toBe(false);   // 空串不算已配
    expect(proxyActiveFromEnv({ https_proxy: 'http://127.0.0.1:7897' })).toBe(true);
    expect(proxyActiveFromEnv({ ALL_PROXY: 'http://x:1' })).toBe(true);
  });
});
