import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileInfoTool } from '../../src/implementations/tools/fs/file-info-tool.js';

const ctx = { sessionId: 'test' };
const created: string[] = [];

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-info-'));
  created.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** 构造只含文件头的最小 PNG（8 签名 + IHDR 块，宽高在偏移 16/20）。 */
function fakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

/** 最小 GIF（'GIF89a' + LE 宽高）。 */
function fakeGif(width: number, height: number): Buffer {
  const buf = Buffer.alloc(13);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

/** 最小 JPEG（SOI + SOF0，高在 +5、宽在 +7）。 */
function fakeJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(20);
  buf[0] = 0xff; buf[1] = 0xd8;      // SOI
  buf[2] = 0xff; buf[3] = 0xc0;      // SOF0
  buf.writeUInt16BE(17, 4);          // 段长
  buf[6] = 8;                        // 精度
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  return buf;
}

describe('FileInfoTool（file-info）', () => {
  it('PNG：真实类型 + 尺寸', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'a.png'), fakePng(1920, 1080));
    const result = await new FileInfoTool({ root }).execute({ filename: 'a.png' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('PNG');
      expect(result.data).toContain('尺寸: 1920×1080');
      expect(result.data).toContain('类别: images');
    }
  });

  it('GIF / JPEG 尺寸', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'b.gif'), fakeGif(320, 240));
    await writeFile(join(root, 'c.jpg'), fakeJpeg(640, 480));
    const tool = new FileInfoTool({ root });
    const gif = await tool.execute({ filename: 'b.gif' }, ctx);
    const jpeg = await tool.execute({ filename: 'c.jpg' }, ctx);
    expect(gif.ok && gif.data.includes('尺寸: 320×240')).toBe(true);
    expect(jpeg.ok && jpeg.data.includes('尺寸: 640×480')).toBe(true);
  });

  it('扩展名骗人时以文件头为准（假 .jpg 实为 PNG）', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'lies.jpg'), fakePng(10, 20));
    const result = await new FileInfoTool({ root }).execute({ filename: 'lies.jpg' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data).toContain('真实类型: PNG');}
  });

  it('音频类走 ffprobe（无则降级提示，不报错）', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'x.mp3'), Buffer.from('ID3\x03\x00\x00\x00\x00', 'binary'));
    const result = await new FileInfoTool({ root }).execute({ filename: 'x.mp3' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('类别: audio');
      expect(result.data).toMatch(/媒体(:|探测)/); // 要么给出探测结果，要么给出降级说明
    }
  });

  it('ffprobe 不存在时不崩（注入假二进制名）', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'y.mp4'), Buffer.alloc(16));
    const result = await new FileInfoTool({ root, ffprobePath: 'definitely-no-such-binary' })
      .execute({ filename: 'y.mp4' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data).toContain('ffprobe 不可用');}
  });

  it('目录被引导用 list-dir；越界与不存在明确报错', async () => {
    const root = await tempRoot();
    await mkdir(join(root, 'sub'), { recursive: true });
    const tool = new FileInfoTool({ root });
    const dirResult = await tool.execute({ filename: 'sub' }, ctx);
    expect(dirResult.ok).toBe(false);
    if (!dirResult.ok) {expect(dirResult.error).toContain('list-dir');}
    expect((await tool.execute({ filename: '../x' }, ctx)).ok).toBe(false);
    expect((await tool.execute({ filename: 'nope.png' }, ctx)).ok).toBe(false);
  });
});
