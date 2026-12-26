/**
 * safe-body.test.ts —— 响应体体积闸门
 *
 * 钉两条防线各自的入口：声明体积先拒；无声明或谎报时由流式累计兜底。
 * 再加 web-fetch 的端到端：超限必须变成工具错误，而不是把进程吃进内存。
 */
import { describe, expect, it } from 'vitest';
import { FetchTool } from '../../src/implementations/tools/web/fetch-tool.js';
import { MAX_TEXT_BODY, readCappedText } from '../../src/implementations/tools/support/safe-body.js';
import { SiteSession } from '../../src/implementations/tools/support/site-session.js';

/** 无 content-length 的分块流（undici 对流式体不自动补声明，正是闸门的主战场）。 */
function streamed(chunks: string[], headers: Record<string, string> = {}): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {controller.enqueue(new TextEncoder().encode(chunk));}
      controller.close();
    },
  });
  return new Response(body, { headers });
}

describe('readCappedText', () => {
  it('限内完整读出；空体得空串', async () => {
    const ok = await readCappedText(streamed(['hello ', 'world']), 1024);
    expect(ok).toEqual({ ok: true, text: 'hello world' });
    expect(await readCappedText(new Response(null), 1024)).toEqual({ ok: true, text: '' });
  });

  it('声明体积超限：先拒，不碰流', async () => {
    const res = await readCappedText(streamed(['x'], { 'content-length': '999999' }), 1024);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toContain('声明体积');
  });

  it('无声明靠流式累计兜底；谎报小声明也照样拦住', async () => {
    const over = await readCappedText(streamed(['a'.repeat(600), 'b'.repeat(600)]), 1024);
    expect(over.ok).toBe(false);
    expect(!over.ok && over.error).toContain('超过上限');

    const lying = await readCappedText(streamed(['a'.repeat(2048)], { 'content-length': '10' }), 1024);
    expect(lying.ok).toBe(false);
  });

  it('多字节字符跨块不裂解（流式解码器逐块喂）', async () => {
    const zh = new TextEncoder().encode('中文内容超闸门测试');
    const first = zh.slice(0, 3);   // 第一个汉字 3 字节，故意切在中间
    const rest = zh.slice(3);
    const body = new ReadableStream<Uint8Array>({
      start(c) {c.enqueue(first);c.enqueue(rest);c.close();},
    });
    const res = await readCappedText(new Response(body), 1024);
    expect(res).toEqual({ ok: true, text: '中文内容超闸门测试' });
  });
});

describe('web-fetch 接入体积闸门', () => {
  it('超限响应报错误；默认常量与选项注入同时生效', async () => {
    expect(MAX_TEXT_BODY).toBeGreaterThan(1024);
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore',
      maxBodyBytes: 1024,
      fetchImpl: async () => streamed(['x'.repeat(900), 'y'.repeat(900)]),
    });
    const result = await tool.execute({ url: 'https://example.test/page' }, { sessionId: 't' });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('超过上限');
  });

  it('限内正常返回不受闸门影响', async () => {
    const tool = new FetchTool({ viaProxy: false, maxCalls: 6, session: new SiteSession({ enabled: true }),
      robotsDefault: 'ignore',
      maxBodyBytes: 4096,
      fetchImpl: async () => streamed(['短正文'], { 'content-type': 'text/plain' }),
    });
    const result = await tool.execute({ url: 'https://example.test/page' }, { sessionId: 't' });
    expect(result.ok).toBe(true);
    expect(result.ok && result.data).toContain('短正文');
  });
});
