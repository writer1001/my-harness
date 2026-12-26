/**
 * platform-extract.test.ts —— 平台结构化取证与"不猜测"纪律
 *
 * 钉三件事：从平台内嵌结构与 OpenGraph 提取页面上实际存在的字段；登录墙/风控识别；
 * 通道失败时响亮拒绝并给出不猜测指引，绝不拿频道定位或账号简介替代具体条目。零网络。
 */
import { describe, expect, it } from 'vitest';
import { detectPlatform, formatPlatformMetadata, parsePlatformMetadata } from '../../src/implementations/adapters/platform-metadata.js';
import { PlatformExtractTool } from '../../src/implementations/tools/sites/platform-tool.js';

describe('parsePlatformMetadata', () => {
  it('识别平台并从 ytInitialPlayerResponse 取具体视频事实', () => {
    expect(detectPlatform('https://www.youtube.com/watch?v=abc')).toBe('youtube');
    expect(detectPlatform('https://www.douyin.com/user/MS4w')).toBe('douyin');
    expect(detectPlatform('https://weibo.com/123/Abc')).toBe('weibo');
    expect(detectPlatform('https://example.test/x')).toBe('generic');
    const html = '<html><meta property="og:image" content="https://i.ytimg.com/vi/abc/hq.jpg">'
      + '<script>var ytInitialPlayerResponse = {"videoDetails":{"title":"具体视频标题","author":"频道名","viewCount":"98765","shortDescription":"描述"}};</script></html>';
    const meta = parsePlatformMetadata(html, 'https://www.youtube.com/watch?v=abc');
    expect(meta.title).toBe('具体视频标题');
    expect(meta.author).toBe('频道名');
    expect(meta.views).toBe('98765');
    expect(meta.images).toContain('https://i.ytimg.com/vi/abc/hq.jpg');
    expect(formatPlatformMetadata(meta)).toContain('播放/互动数：98765');
  });

  it('登录墙如实标记，不补造缺席字段', () => {
    const meta = parsePlatformMetadata('<html><meta property="og:title" content="某主页"><body>请登录后查看</body></html>', 'https://www.douyin.com/user/x');
    expect(meta.blockers).toContain('登录墙');
    expect(meta.author).toBeUndefined();
    expect(formatPlatformMetadata(meta)).toContain('不得用频道定位或账号简介代替题目问的具体条目');
  });
});

describe('PlatformExtractTool', () => {
  const ctx = { sessionId: 's' };

  it('HTTP 502 时响亮失败并给出不猜测纪律', async () => {
    const tool = new PlatformExtractTool({
      viaProxy: true,
      fetchImpl: async () => new Response('502 Bad Gateway', { status: 502, statusText: 'Bad Gateway' }),
    });
    const result = await tool.execute({ url: 'https://www.youtube.com/watch?v=abc' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('502');
      expect(result.error).toContain('禁止猜测');
      expect(result.errorKind).toBe('network');
    }
  });

  it('登录墙页面拒绝并禁止猜测', async () => {
    const tool = new PlatformExtractTool({
      viaProxy: true,
      fetchImpl: async () => new Response('<html><meta property="og:title" content="抖音"><body>请登录</body></html>', { status: 200 }),
    });
    const result = await tool.execute({ url: 'https://www.douyin.com/user/x' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('登录墙');
      expect(result.errorKind).toBe('policy');
    }
  });

  it('结构化页面提取成功并列出图片地址', async () => {
    const tool = new PlatformExtractTool({
      viaProxy: true,
      fetchImpl: async () => new Response('<html><meta property="og:title" content="榜单正文">'
        + '<meta property="og:image" content="https://tvax1.sinaimg.cn/large/abc.jpg"></html>', { status: 200 }),
    });
    const result = await tool.execute({ url: 'https://weibo.com/123/Abc' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('榜单正文');
      expect(result.data).toContain('https://tvax1.sinaimg.cn/large/abc.jpg');
    }
  });
});
