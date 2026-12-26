import { describe, expect, it } from 'vitest';
import { parseRobots, RobotsCache } from '../../src/implementations/tools/support/robots.js';

describe('parseRobots（纯解析）', () => {
  const text = [
    '# 注释行',
    'User-agent: *',
    'Disallow: /admin',
    'Allow: /admin/public',
    '',
    'User-agent: dsh-agent',
    'User-agent: other-bot',
    'Disallow: /secret',
    'Crawl-delay: 2.5',
  ].join('\n');

  it('组内最长前缀优先；allow 与 disallow 同规则冲突按更长者', () => {
    const policy = parseRobots(text, 'dsh-agent/0.1');
    expect(policy.allowed('/secret/x')).toBe(false);
    expect(policy.allowed('/other')).toBe(true);
    // dsh-agent 组不含 /admin 规则；全局组规则不参与本 UA —— 事实标准按"最具体组"取。
  });

  it('未匹配到的 UA 落到 * 组', () => {
    const policy = parseRobots(text, 'random-crawler');
    expect(policy.allowed('/admin/keys')).toBe(false);
    expect(policy.allowed('/admin/public/docs')).toBe(true); // 更长 Allow 覆盖
  });

  it('Crawl-delay 归属组、支持小数', () => {
    expect(parseRobots(text, 'dsh-agent/0.1').crawlDelaySec).toBe(2.5);
    expect(parseRobots(text, 'random-crawler').crawlDelaySec).toBeUndefined();
  });

  it('空 Disallow = 全放行；通配 * 与尾部 $ 锚定', () => {
    const policy = parseRobots('User-agent: *\nDisallow:\nDisallow: /*.pdf$\nDisallow: /tmp/old');
    expect(policy.allowed('/anything.html')).toBe(true);
    expect(policy.allowed('/report.pdf')).toBe(false);       // *.pdf$ 命中
    expect(policy.allowed('/report.pdf.bak')).toBe(true);    // $ 锚定不误伤
    expect(policy.allowed('/tmp/older/x')).toBe(false);      // 前缀匹配
  });

  it('UA 行连续归同组，规则行打断后开新组；无 * 组时互不影响', () => {
    const robots = 'User-agent: alpha\nDisallow: /a\nUser-agent: beta\nUser-agent: gamma\nDisallow: /b';
    // beta/gamma 连续 UA 行并入同组
    expect(parseRobots(robots, 'gamma/1.0').allowed('/b')).toBe(false);
    expect(parseRobots(robots, 'beta/2.0').allowed('/b')).toBe(false);
    // alpha 组被规则行隔断；无 * 组时 alpha 不受 /b 影响
    expect(parseRobots(robots, 'alpha/1').allowed('/b')).toBe(true);
    expect(parseRobots(robots, 'alpha/1').allowed('/a')).toBe(false);
  });
  it('同长度 allow/disallow 无论出现顺序，allow 胜出', () => {
    expect(parseRobots('User-agent: *\nDisallow: /x\nAllow: /x').allowed('/x')).toBe(true);
    expect(parseRobots('User-agent: *\nAllow: /x\nDisallow: /x').allowed('/x')).toBe(true);
  });
});

describe('RobotsCache（拉取与容错）', () => {
  const robotsBody = 'User-agent: *\nDisallow: /no';

  it('缓存命中不重复拉取；按 origin 分键', async () => {
    let hits = 0;
    const cache = new RobotsCache({ viaProxy: false,
      fetchImpl: (async () => {
        hits += 1;
        return new Response(robotsBody, { status: 200 });
      }) as typeof fetch,
    });
    const a = await cache.policy('http://x.test');
    const b = await cache.policy('http://x.test');
    const c = await cache.policy('http://y.test');
    expect(a).toBe(b);            // 同一 Promise（缓存复用）
    expect(c).not.toBe(a);        // 不同 origin 各自拉取
    expect(a.allowed('/no')).toBe(false);
  });

  it('4xx 是确定答复→缓存；瞬时错误 fail-open 且不缓存，下次重拉', async () => {
    let calls = 0;
    const cache = new RobotsCache({ viaProxy: false,
      fetchImpl: (async () => {
        calls += 1;
        if (calls === 1) {return new Response('', { status: 404 });}
        if (calls === 2) {throw new Error('offline');}
        return new Response(robotsBody, { status: 200 });
      }) as typeof fetch,
    });
    // 404：fail-open 并缓存，同 origin 再问不发请求
    const notFound = await cache.policy('http://x.test');
    expect(notFound.allowed('/any')).toBe(true);
    expect(await cache.policy('http://x.test')).toBe(notFound);
    expect(calls).toBe(1);

    // 网络异常：fail-open 不缓存，下次重拉成功 → 策略生效
    expect((await cache.policy('http://y.test')).allowed('/no')).toBe(true);
    const recovered = await cache.policy('http://y.test');
    expect(recovered.allowed('/no')).toBe(false);
    expect(calls).toBe(3);
  });
});
