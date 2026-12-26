import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DocumentReadTool } from '../../src/implementations/tools/fs/document-read-tool.js';

const ctx = { sessionId: 'test' };
const created: string[] = [];

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-doc-'));
  created.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/**
 * 手工构造最小合法 PDF（1~n 页，每页一行文本，xref 偏移现算）。
 * 不为测试引第三方生成库——百来行模板拼接即可产出 pdf.js 能解析的文件。
 */
function buildMinimalPdf(texts: string[]): Buffer {
  const n = texts.length;
  const parts: Buffer[] = [];
  let pos = 0;
  const push = (s: string): void => { const b = Buffer.from(s, 'ascii'); parts.push(b); pos += b.length; };
  const offsets: number[] = [];
  // 对象编号：1 catalog、2 pages、每页两个对象(page+content)、最后一个是 font。
  const fontId = 3 + 2 * n;
  push('%PDF-1.4\n');
  offsets[1] = pos; push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  const kids = Array.from({ length: n }, (_, i) => `${3 + 2 * i} 0 R`).join(' ');
  offsets[2] = pos; push(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${n} >>\nendobj\n`);
  texts.forEach((text, i) => {
    const pageId = 3 + 2 * i;
    const contentId = pageId + 1;
    offsets[pageId] = pos;
    push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>\nendobj\n`);
    const stream = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`;
    offsets[contentId] = pos;
    push(`${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`);
  });
  offsets[fontId] = pos;
  push(`${fontId} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`);
  const total = fontId + 1;
  const xrefPos = pos;
  push(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let i = 1; i < total; i += 1) {push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);}
  push(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  return Buffer.concat(parts);
}

/** CRC32（zip 必需）。 */
function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));}
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 手工构造 stored（不压缩）ZIP——够格当 docx：OOXML 就是 zip 容器，
 * mammoth 只需要 [Content_Types].xml、_rels/.rels、word/document.xml 三件。
 */
function buildZip(files: Array<{ name: string; content: string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const data = Buffer.from(file.content, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30 + name.length + data.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30); data.copy(local, 30 + name.length);
    locals.push(local);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const DOCX_FILES = [
  { name: '[Content_Types].xml', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
  { name: '_rels/.rels', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
  { name: 'word/document.xml', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + '<w:p><w:r><w:t>Hello from DOCX 正文</w:t></w:r></w:p></w:body></w:document>' },
];

describe('DocumentReadTool（document-read）', () => {
  it('PDF：提取正文并带页界标记', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'a.pdf'), buildMinimalPdf(['Hello PDF Text']));
    const result = await new DocumentReadTool({ root }).execute({ filename: 'a.pdf' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toContain('Hello PDF Text');
      expect(result.data).toContain('第 1/1 页');
      expect(result.data).toContain('PDF 1 页');
    }
  });

  it('DOCX：解出正文文本', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'b.docx'), buildZip(DOCX_FILES));
    const result = await new DocumentReadTool({ root }).execute({ filename: 'b.docx' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data).toContain('Hello from DOCX 正文');}
  });

  it('max_chars 截断有标注', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'c.docx'), buildZip(DOCX_FILES));
    const result = await new DocumentReadTool({ root }).execute({ filename: 'c.docx', max_chars: 5 }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {expect(result.data).toContain('[已截断，超出');}
  });

  it('非支持格式：.doc 提示转换，.txt 引导 file-read', async () => {
    const root = await tempRoot();
    const tool = new DocumentReadTool({ root });
    await writeFile(join(root, 'old.doc'), 'x');
    await writeFile(join(root, 'readme.txt'), 'x');
    const doc = await tool.execute({ filename: 'old.doc' }, ctx);
    expect(!doc.ok && doc.error.includes('.docx')).toBe(true);
    const txt = await tool.execute({ filename: 'readme.txt' }, ctx);
    expect(!txt.ok && txt.error.includes('file-read')).toBe(true);
  });

  it('零文本 PDF（扫描件形态）：报"未提取到任何文字"而非谎称提取成功（A1 回归）', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'scan.pdf'), buildMinimalPdf(['']));
    const result = await new DocumentReadTool({ root }).execute({ filename: 'scan.pdf' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('扫描件');}
  });

  it('超过整本解析门槛且未指定页码时拒绝（同步解析不可中断）', async () => {
    const root = await tempRoot();
    // 用多页构造一份"超过门槛"的合法 PDF：门槛设得极小即可，不必造真巨型文件。
    // 页文本必须 ASCII：Helvetica 的单字节编码装不下汉字，写中文会让断言变成编码测试。
    const pdf = buildMinimalPdf(Array.from({ length: 30 }, (_, i) => `page ${i + 1} body text`));
    await writeFile(join(root, 'big.pdf'), pdf);
    const tool = new DocumentReadTool({ root, fullParseMb: 0.00001 });

    const bare = await tool.execute({ filename: 'big.pdf' }, ctx);
    expect(bare.ok).toBe(false);
    if (!bare.ok) {
      expect(bare.error).toContain('拒绝整本解析');
      expect(bare.error).toContain('page_from'); // 报错必须给出路，否则模型只会原样重试
    }

    // 指定页码范围即视为知情选择：同一文件放行，且内容确实取到了。
    const paged = await tool.execute({ filename: 'big.pdf', page_from: 1, page_to: 2 }, ctx);
    expect(paged.ok).toBe(true);
    if (paged.ok) {expect(paged.data).toContain('page 1 body text');}

    // 门槛设为 0 表示关掉这道闸（自用场景显式担责）。
    const off = new DocumentReadTool({ root, fullParseMb: 0 });
    expect((await off.execute({ filename: 'big.pdf' }, ctx)).ok).toBe(true);
  });

  it('超过 maxFileMb 预检拒绝读入（D3）', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'fat.pdf'), buildMinimalPdf(['Hi']));
    const result = await new DocumentReadTool({ root, maxFileMb: 0.00001 }).execute({ filename: 'fat.pdf' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toContain('拒绝读入内存');}
  });

  it('损坏 PDF → Parse Error 而非崩溃', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'broken.pdf'), Buffer.from('not a pdf at all'));
    const result = await new DocumentReadTool({ root }).execute({ filename: 'broken.pdf' }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {expect(result.error).toMatch(/Parse Error|File Error/);}
  });

  it('越界路径被拒', async () => {
    const root = await tempRoot();
    const result = await new DocumentReadTool({ root }).execute({ filename: '../secret.pdf' }, ctx);
    expect(result.ok).toBe(false);
  });

  it('PDF 分页：page_from/page_to 取指定页，页号标记保持全局编号', async () => {
    const root = await tempRoot();
    // 手拼 PDF 只有 Helvetica 标准编码（无中文字形映射），测试内容用 ASCII。
    await writeFile(join(root, 'three.pdf'), buildMinimalPdf(['PAGE-ONE-Alpha', 'PAGE-TWO-Bravo', 'PAGE-THREE-Charlie']));
    const tool = new DocumentReadTool({ root });

    const only2 = await tool.execute({ filename: 'three.pdf', page_from: 2 }, ctx);
    expect(only2.ok).toBe(true);
    if (only2.ok) {
      expect(only2.data).toContain('第 2/3 页');
      expect(only2.data).not.toContain('第 1/3 页');
      expect(only2.data).toContain('PAGE-TWO-Bravo');
      expect(only2.data).not.toContain('PAGE-ONE-Alpha');
      expect(only2.data).toContain('返回第 2-2 页');
    }

    const range = await tool.execute({ filename: 'three.pdf', page_from: 2, page_to: 3 }, ctx);
    if (range.ok) {
      expect(range.data).toContain('PAGE-TWO-Bravo');
      expect(range.data).toContain('PAGE-THREE-Charlie');
      expect(range.data).not.toContain('PAGE-ONE-Alpha');
    }

    const oob = await tool.execute({ filename: 'three.pdf', page_from: 9 }, ctx);
    expect(!oob.ok && oob.error.includes('超出范围')).toBe(true);
  });

  it('offset 分段（PDF 未分页/DOCX）；DOCX 拒绝分页参数', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'three.pdf'), buildMinimalPdf(['ABCDEFGHIJ', 'KLMNOPQRST', 'UVWXYZ']));
    const tool = new DocumentReadTool({ root });

    const paged = await tool.execute({ filename: 'three.pdf', offset: 5, max_chars: 20 }, ctx);
    expect(paged.ok).toBe(true);
    if (paged.ok) {expect(paged.data).toContain('自偏移 5');}

    await writeFile(join(root, 'b.docx'), buildZip(DOCX_FILES));
    const bad = await tool.execute({ filename: 'b.docx', page_from: 2 }, ctx);
    expect(!bad.ok && bad.error.includes('仅支持 PDF')).toBe(true);
    const off = await tool.execute({ filename: 'b.docx', offset: 6 }, ctx);
    if (off.ok) {expect(off.data).toContain('自偏移 6');}
  });
});
