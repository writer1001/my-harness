/**
 * site-session.test.ts —— 站点浏览态（L5）
 *
 * 形状来自实测（docs/measurements.md）：微博容器接口对冷请求返 432、入口页 302 到 visitor 域
 * 下发 WEIBOCN_FROM；X 下发 guest_id/ct0。所以测试重点不是"能不能存字符串"，而是三件容易做错的事：
 * 跨子域的 cookie 回带（域匹配的点边界）、访客墙后的按需预热与只试一次、cookie 值不外泄。
 * 全部注入假 fetch，零网络。
 */
import { describe, expect, it } from 'vitest';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';
import { FetchTool } from '../../src/implementations/tools/web/fetch-tool.js';

const ctx = { sessionId: 'test' };

function stub(steps: Array<{ status: number; location?: string; setCookies?: readonly string[]; body?: string }>) {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url: String(input), headers: { ...h } });
    const step = steps.shift();
    if (step === undefined) {throw new Error('stub 步骤耗尽');}
    const out: [string, string][] = [];
    if (step.location !== undefined) {out.push(['location', step.location]);}
    for (const c of step.setCookies ?? []) {out.push(['set-cookie', c]);}
    return new Response(step.body ?? '', { status: step.status, headers: out });
  }) as typeof fetch;
  return { impl, seen };
}

describe('cookie 回带规则', () => {
  it('域匹配看点边界：weibo.cn 配 m.weibo.cn 与自身，但不配 notweibo.cn', () => {
    const s = new SiteSession({ enabled: true });
    s.observe('https://visitor.passport.weibo.cn/visitor/yes', fakeResponse([['set-cookie', 'V=1; Domain=weibo.cn; Path=/']]));
    expect(s.requestHeaders('https://m.weibo.cn/api/x').Cookie).toBe('V=1');
    expect(s.requestHeaders('https://notweibo.cn/api/x').Cookie).toBeUndefined();  // 少点边界就跨站泄露
    expect(s.requestHeaders('https://weibo.cn/').Cookie).toBe('V=1');           // 域本身精确匹配也算
  });

  it('未写 Domain 时只回原主机（host-only cookie）', () => {
    const s = new SiteSession({ enabled: true });
    s.observe('https://x.com/a', fakeResponse([['set-cookie', 'guest_id=g1; Path=/; Max-Age=3600']]));
    expect(s.requestHeaders('https://x.com/b').Cookie).toBe('guest_id=g1');
    expect(s.requestHeaders('https://abs.x.com/b').Cookie).toBeUndefined();
  });

  it('Path 限定生效：/api 下的 cookie 不带去别的路径', () => {
    const s = new SiteSession({ enabled: true });
    s.observe('https://x.test/api/list', fakeResponse([['set-cookie', 'k=v; Path=/api'] ]));
    expect(s.requestHeaders('https://x.test/api/detail').Cookie).toBe('k=v');
    expect(s.requestHeaders('https://x.test/home').Cookie).toBeUndefined();
  });

  it('Max-Age=0 是删除指令；同名覆盖不留旧值', () => {
    const s = new SiteSession({ enabled: true });
    s.observe('https://x.test/a', fakeResponse([['set-cookie', 'n=1; Path=/; Max-Age=3600']]));
    expect(s.requestHeaders('https://x.test/b').Cookie).toBe('n=1');
    s.observe('https://x.test/c', fakeResponse([['set-cookie', 'n=; Path=/; Max-Age=0']]));
    expect(s.requestHeaders('https://x.test/d').Cookie).toBeUndefined();
  });

  it('已过期（Expires 在过去）的 cookie 直接不记', () => {
    const s = new SiteSession({ enabled: true });
    s.observe('https://x.test/a', fakeResponse([['set-cookie', 'old=1; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT']]));
    expect(s.stats.cookies).toBe(0);
  });
});

describe('轨迹与容量', () => {
  it('Referer 指向上一跳，且同页重取不自我 refer', () => {
    const s = new SiteSession({ enabled: true });
    s.observe('https://x.test/a', fakeResponse([], 'https://x.test/a'));
    expect(s.requestHeaders('https://x.test/b').Referer).toBe('https://x.test/a');
    s.observe('https://x.test/b', fakeResponse([], 'https://x.test/b'));
    expect(s.requestHeaders('https://x.test/b').Referer).toBeUndefined();
  });

  it('主机数超上限时淘汰最久未碰的，不拒绝新站', () => {
    const s = new SiteSession({ enabled: true });
    for (let i = 0; i < 70; i += 1) {
      const host = `h${i}.test`;
      s.markSent(`https://${host}/`);
      s.observe(`https://${host}/`, fakeResponse([], `https://${host}/`));
    }
    expect(s.stats.hosts).toBeLessThanOrEqual(64);
    // 最新的还在，最老的已被挤掉
    expect(s.requestHeaders('https://h69.test/next').Referer).toBe('https://h69.test/');
    expect(s.requestHeaders('https://h0.test/next').Referer).toBeUndefined();
  });

  it('enabled=false 时完全不加头也不记账', () => {
    const s = new SiteSession({ enabled: false });
    s.observe('https://x.test/a', fakeResponse([['set-cookie', 'k=v; Path=/']], 'https://x.test/a'));
    expect(s.requestHeaders('https://x.test/b')).toEqual({});
    expect(s.shouldWarmUp('https://x.test/b', 432, 'https://x.test/b')).toBe(false);
  });
});

describe('访客墙判定与按需预热', () => {
  const url = 'https://m.weibo.cn/api/container/getIndex?containerid=1';

  it('坏 URL 返回 false 而不是抛穿（判定早于工具的错误处理）', () => {
    const s = new SiteSession({ enabled: true });
    expect(s.shouldWarmUp('not a url', 432, 'not a url')).toBe(false);
    expect(s.shouldWarmUp('javascript:alert(1)', 403, 'javascript:alert(1)')).toBe(false);
    expect(s.lastHitAt('nonsense')).toBeUndefined();
    expect(s.requestHeaders('nonsense')).toEqual({});
  });

  it('432/401/403 触发预热；200/404/429 不触发', () => {
    const s = new SiteSession({ enabled: true });
    expect(s.shouldWarmUp(url, 432, url)).toBe(true);   // 微博访客墙专有码
    const s2 = new SiteSession({ enabled: true });
    expect(s2.shouldWarmUp(url, 403, url)).toBe(true);  // 知乎式直拒
    const s3 = new SiteSession({ enabled: true });
    expect(s3.shouldWarmUp(url, 302, 'https://www.xiaohongshu.com/login?redirect=1')).toBe(true);
    for (const [status, landed] of [[200, url], [404, url], [429, url], [302, 'https://cdn.test/ok']] as Array<[number, string]>) {
      const s4 = new SiteSession({ enabled: true });
      expect(s4.shouldWarmUp(url, status, landed), `${status} ${landed}`).toBe(false);
    }
  });

  it('每主机只试一次：warmed 之后同样的 432 不再挠门', () => {
    const s = new SiteSession({ enabled: true });
    expect(s.shouldWarmUp(url, 432, url)).toBe(true);
    s.markWarmed(url);
    expect(s.shouldWarmUp(url, 432, url)).toBe(false);
  });

  it('本地主机永不预热（测试服务器不该被拿去敲门）', () => {
    const s = new SiteSession({ enabled: true });
    expect(s.shouldWarmUp('http://localhost:1234/x', 403, 'http://localhost:1234/x')).toBe(false);
  });

  it('入口地址只取站点根，路径不外溢', () => {
    expect(SiteSession.entryUrl('https://m.weibo.cn/api/x?a=1#frag')).toBe('https://m.weibo.cn/');
    expect(SiteSession.entryUrl('file:///etc/passwd')).toBeUndefined();
    expect(SiteSession.entryUrl('nope')).toBeUndefined();
  });
});

describe('FetchTool 的预热链路（端到端形状，零网络）', () => {
  it('冷请求 432 → 自动走入口页拿游客 cookie → 重试成功且带上 cookie', async () => {
    const { impl, seen } = stub([
      { status: 432 },                                                          // 冷请求撞访客墙
      { status: 302, location: 'https://m.weibo.cn/', setCookies: [] },          // 入口页 302
      { status: 200, setCookies: ['WEIBOCN_FROM=1199999999; Domain=weibo.cn; Path=/'] },
      { status: 200, body: '{"ok":1,"data":{"list":[{"text":"第一条微博"}]}}' },  // 重试拿到内容
    ]);
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), fetchImpl: impl, robotsDefault: 'ignore' });
    const r = await tool.execute({ url: 'https://m.weibo.cn/api/container/getIndex?containerid=1' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.data).toContain('第一条微博');}   // 新护栏下，有正文才算成功
    expect(seen.map((s) => s.url)).toEqual([
      'https://m.weibo.cn/api/container/getIndex?containerid=1',
      'https://m.weibo.cn/',
      'https://m.weibo.cn/',
      'https://m.weibo.cn/api/container/getIndex?containerid=1',
    ]);
    expect(seen[3]?.headers['Cookie']).toBe('WEIBOCN_FROM=1199999999');
  });

  it('预热后仍失败：不把同一站反复敲门，错误如实回喂', async () => {
    const { impl, seen } = stub([
      { status: 403 },
      { status: 200 },        // 预热入口页（无 cookie 下发）
      { status: 403 },        // 重试仍拒
    ]);
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), fetchImpl: impl, robotsDefault: 'ignore' });
    const r = await tool.execute({ url: 'https://www.zhihu.com/question/1' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('403');}
    // 只有 3 次请求：api、入口、api 重试。没有第四次。
    expect(seen).toHaveLength(3);
  });

  it('游客 cookie 不进回喂文本，也不进诊断（纪律 1）', async () => {
    const { impl } = stub([
      { status: 432 },
      { status: 200, setCookies: ['SECRET_VISITOR=super-value-42; Domain=weibo.cn; Path=/'] },
      { status: 200 },
    ]);
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), fetchImpl: impl, robotsDefault: 'ignore' });
    const r = await tool.execute({ url: 'https://m.weibo.cn/api/x' }, ctx);
    const dump = JSON.stringify(r);
    expect(dump).not.toContain('SECRET_VISITOR');
    expect(dump).not.toContain('super-value-42');
  });
});

describe('空正文不算成功（静默失效护栏）', () => {
  it('200 但零字节 → 回喂失败并禁止"据此断定无内容"', async () => {
    const { impl } = stub([{ status: 200 }]);
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), fetchImpl: impl, robotsDefault: 'ignore' });
    const r = await tool.execute({ url: 'https://m.weibo.cn/api/container/getIndex?containerid=1' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('正文为空');
      expect(r.error).toContain('不要据此断定');
    }
  });

  it('有正文的页不受这条护栏影响', async () => {
    const { impl } = stub([{ status: 200, body: '{"ok":1,"data":{"list":[]}}' }]);
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }), fetchImpl: impl, robotsDefault: 'ignore' });
    const r = await tool.execute({ url: 'https://m.weibo.cn/api/container/getIndex?containerid=1' }, ctx);
    expect(r.ok).toBe(true);   // 空数组是合法答案，与"零字节被打发走"是两回事
    if (r.ok) {expect(r.data).toContain('"ok":1');}
  });
});

describe('会话态反感的自适应降级（实测：B站带游客 cookie 反而 412）', () => {
  const seed = (): SiteSession => {
    const s = new SiteSession({ enabled: true });
    s.observe('https://api.bilibili.com/x/web-interface/view', fakeResponse([['set-cookie', 'buvid3=AAA; Path=/; Max-Age=3600']]));
    return s;
  };

  it('带 cookie 碰上 412 → 该主机从此不发 cookie', () => {
    const s = seed();
    expect(s.requestHeaders('https://api.bilibili.com/x/space/arc/search?mid=1').Cookie).toBe('buvid3=AAA');
    s.observe('https://api.bilibili.com/x/space/arc/search?mid=1', fakeResponse412());
    expect(s.requestHeaders('https://api.bilibili.com/x/space/arc/search?mid=2').Cookie).toBeUndefined();
    expect(s.stats.cookies).toBe(0);   // 该主机的 cookie 已抹干
  });

  it('401/403 不触发降级：那往往是"还缺登录态"，预热能解，不能当成 cookie 有害', () => {
    for (const status of [401, 403, 432]) {
      const s = seed();
      const res = new Response('', { status });
      s.observe('https://api.bilibili.com/x/space/arc/search', res);
      expect(s.requestHeaders('https://api.bilibili.com/x/space/arc/search?next=1').Cookie, String(status)).toBe('buvid3=AAA');
    }
  });

  it('不带 cookie 时吃 412 不归因会话态（该主机之前的记录不该被误杀）', () => {
    const s = new SiteSession({ enabled: true });
    s.observe('https://other.test/api', new Response('', { status: 412 }));   // 此时 jar 为空
    s.observe('https://other.test/api', fakeResponse([['set-cookie', 'k=v; Path=/']]));
    expect(s.requestHeaders('https://other.test/next').Cookie).toBe('k=v');    // 没带 cookie 被拒不等于 cookie 有害
    // 另一台已带 cookie 的主机不受牽连
    const kept = seed();
    expect(kept.requestHeaders('https://api.bilibili.com/x/player/stat').Cookie).toBe('buvid3=AAA');
  });

  it('Referer 链不因降级一并关掉：两者是完全不同的机制', () => {
    const s = seed();
    s.observe('https://api.bilibili.com/x/space/arc/search?mid=1', fakeResponse412());
    const headers = s.requestHeaders('https://api.bilibili.com/x/player/stat?aid=2');   // 换了路径，不自我 refer
    expect(headers.Cookie).toBeUndefined();
    expect(headers.Referer).toBeDefined();
  });
});

/** 412 响应（风控拒），带 cookie 时触发会话态降级。 */
function fakeResponse412(): Response {return new Response('', { status: 412 });}

/** 造一个带指定响应头的 Response；url 用于模拟跟完重定向后的终点。 */
function fakeResponse(headers: readonly (readonly [string, string])[], url = ''): Response {
  const res = new Response('', { status: 200, headers: headers.map(([k, v]) => [k, v]) });
  if (url !== '') {
    Object.defineProperty(res, 'url', { value: url });
  }
  return res;
}
