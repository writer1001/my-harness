/**
 * bilibili-tool.test.ts —— B 站适配器与工具壳
 *
 * 注入假 PageFetcher，零网络。要钉住的不是"能不能解析 JSON"，而是这个适配器的立场：
 * 接口收紧或风控时必须报出可行动的原因，绝不返回空列表——空列表会被模型读成"这 UP 主没发过东西"。
 * 业务码形状取自实测响应（-352 风控、-799 频繁、200+HTML 的 412 变体）。
 */
import { describe, expect, it } from 'vitest';
import { BilibiliTool } from '../../src/implementations/tools/sites/bilibili-tool.js';
import { parseBiliTarget } from '../../src/implementations/adapters/bilibili.js';
import type { FetchResult, PageFetcher } from '../../src/implementations/fetcher/index.js';

const ctx = { sessionId: 'test' };

function toolReturning(result: FetchResult, captured?: { url?: string }[]): BilibiliTool {
  const fetcher: PageFetcher = {
    channel: 'http',
    async fetch(url: string) {
      if (captured !== undefined) {captured.push({ url });}
      return result;
    },
    async close() {},
  };
  return new BilibiliTool({ fetcher, viaProxy: false });
}

const VIEW = JSON.stringify({
  code: 0,
  data: {
    bvid: 'BV1GJ411x7h7', title: '【官方 MV】Never Gonna Give You Up', desc: '一首经典歌曲。',
    pubdate: 1589738400, duration: 212, owner: { name: '索尼音乐中国', mid: 604478798 },
    stat: { view: 109404320, danmaku: 15234 },
    pages: [{ cid: 1, part: '正片' }],
  },
});
const POSTS = JSON.stringify({
  code: 0,
  data: { list: { vlist: [
    { bvid: 'BVaaaa1111', title: '最新一集', created: 1764000000, length: '24:31', play: 812345 },
    { bvid: 'BVbbbb2222', title: '上一集', created: 1761408000, length: '1:02:03', play: 12345678 },
  ] } },
});

describe('parseBiliTarget', () => {
  it('认得 BV 号、纯 UID、视频链接、空间链接', () => {
    expect(parseBiliTarget('BV1GJ411x7h7')).toEqual({ kind: 'video', bvid: 'BV1GJ411x7h7' });
    expect(parseBiliTarget('546195')).toEqual({ kind: 'user', mid: '546195' });
    expect(parseBiliTarget('https://www.bilibili.com/video/BV1GJ411x7h7/?p=2')).toEqual({ kind: 'video', bvid: 'BV1GJ411x7h7' });
    expect(parseBiliTarget('https://space.bilibili.com/546195/video')).toEqual({ kind: 'user', mid: '546195' });
  });

  it('认不出的一律拒绝，不猜', () => {
    for (const bad of ['https://example.com/video/BV1', '随便一句话', 'BV1', '']) {
      expect(parseBiliTarget(bad), bad).toBeNull();
    }
  });
});

describe('BilibiliTool 成功路径', () => {
  it('视频：标题/UP/日期/时长/播放/弹幕/来源都排进回报', async () => {
    const r = await toolReturning({ ok: true, status: 200, finalUrl: 'https://api/x', body: VIEW, contentType: 'application/json', channel: 'http' })
      .execute({ target: 'BV1GJ411x7h7' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('【官方 MV】Never Gonna Give You Up');
      expect(r.data).toContain('索尼音乐中国');
      expect(r.data).toContain('2020-05-17');
      expect(r.data).toContain('3:32');
      expect(r.data).toContain('1.09亿');           // 播放数分组可读
      expect(r.data).toContain('来源: https://www.bilibili.com/video/BV1GJ411x7h7/');
    }
  });

  it('投稿：新→旧逐条，mm:ss 与 hh:mm:ss 都能换算', async () => {
    const captured: { url?: string }[] = [];
    const r = await toolReturning({ ok: true, status: 200, finalUrl: 'https://api/y', body: POSTS, contentType: 'application/json', channel: 'http' }, captured)
      .execute({ target: '546195', limit: 2 }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('最新 2 条（新→旧）');
      expect(r.data).toContain('BVaaaa1111');
      expect(r.data).toContain('24:31');
      expect(r.data).toContain('1:02:03');
      expect(r.data).toContain('1234.6万');
    }
    // 走的是不带签名的老接口，且按发布时间排序
    expect(captured[0]?.url).toContain('order=pubdate');
  });
});

describe('BilibiliTool 的失败态度（不许把风控读成"没内容"）', () => {
  it('业务码 -352：报出风控并点名 wbi 签名，不给空结果', async () => {
    const body = JSON.stringify({ code: -352, message: '风控校验失败', data: { v_voucher: 'x' } });
    const r = await toolReturning({ ok: true, status: 200, finalUrl: 'https://api/y', body, contentType: 'application/json', channel: 'http' })
      .execute({ target: '546195', mode: 'posts' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('code=-352');
      expect(r.error).toContain('wbi');
    }
  });

  it('200 + HTML（实测 412 变体）：判为接口变了/被风控，而不是解析失败', async () => {
    const r = await toolReturning({ ok: true, status: 200, finalUrl: 'https://api/y', body: '<!DOCTYPE html><html>风控</html>', contentType: 'text/html', channel: 'http' })
      .execute({ target: 'BV1GJ411x7h7' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('未返回 JSON');}
  });

  it('HTTP 非 200：带状态码与终态 URL 报出；风控型 412 额外说白', async () => {
    const r = await toolReturning({ ok: true, status: 412, finalUrl: 'https://api/y', body: '', contentType: '', channel: 'http' })
      .execute({ target: 'BV1GJ411x7h7' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('HTTP 412');
      expect(r.error).toContain('风控');
    }
    // 普通 5xx 不该被贴上风控标签
    const plain = await toolReturning({ ok: true, status: 503, finalUrl: 'https://api/y', body: '', contentType: '', channel: 'http' })
      .execute({ target: 'BV1GJ411x7h7' }, ctx);
    expect(!plain.ok && plain.error.includes('风控')).toBe(false);
  });

  it('-799 限流提示给出可行动建议（不是只复述"频繁"）', async () => {
    const body = JSON.stringify({ code: -799, message: '请求过于频繁' });
    const r = await toolReturning({ ok: true, status: 200, finalUrl: 'https://api/y', body, contentType: 'application/json', channel: 'http' })
      .execute({ target: '546195', mode: 'posts' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('不要连续多次');}
  });

  it('通道本身失败：原因原样上抛', async () => {
    const r = await toolReturning({ ok: false, error: 'Network Error: socket hang up', channel: 'http' })
      .execute({ target: 'BV1GJ411x7h7' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('socket hang up');}
  });

  it('接口给了空列表时如实说"可能未公开或已防护"，不当成成功数据静默返回', async () => {
    const body = JSON.stringify({ code: 0, data: { list: { vlist: [] } } });
    const r = await toolReturning({ ok: true, status: 200, finalUrl: 'https://api/y', body, contentType: 'application/json', channel: 'http' })
      .execute({ target: '546195' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {expect(r.data).toContain('未公开投稿');}
  });

  it('目标形态与模式冲突：说清该怎么给参数', async () => {
    const tool = toolReturning({ ok: true, status: 200, finalUrl: 'u', body: '{}', contentType: '', channel: 'http' });
    const r = await tool.execute({ target: 'BV1GJ411x7h7', mode: 'posts' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {expect(r.error).toContain('UID');}
  });

  it('参数护栏：未知键、越界 limit、认不出的目标一律拒绝', async () => {
    const tool = toolReturning({ ok: true, status: 200, finalUrl: 'u', body: '{}', contentType: '', channel: 'http' });
    expect((await tool.execute({ target: 'BV1GJ411x7h7', maxResults: 3 }, ctx)).ok).toBe(false);
    expect((await tool.execute({ target: 'BV1GJ411x7h7', limit: 999 }, ctx)).ok).toBe(false);
    expect((await tool.execute({ target: '不是B站的东西啊啊' }, ctx)).ok).toBe(false);
  });
});
