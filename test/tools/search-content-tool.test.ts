/**
 * search-content-tool.test.ts —— 内容搜索
 *
 * 最重要的断言只有一条：**凭据文件必须被跳过**。这个工具扫全仓并把命中行原样回喂，
 * 若不排除 config.json，模型搜一句 apiKey 就能拿到密钥全文——读侧那道拉黑等于白设。
 * 其余是扫描类工具的自保护：忽略目录、二进制、超大文件、命中上限。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SearchContentTool } from '../../src/implementations/tools/fs/search-content-tool.js';

const ctx = { sessionId: 's' };
const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tree(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-grep-'));
  created.push(dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(dir, '.git'), { recursive: true });
  await mkdir(join(dir, 'input'), { recursive: true });

  await writeFile(join(dir, 'src', 'app.ts'), 'const secret = "alpha";\nexport function go() { return 1; }\n', 'utf8');
  await writeFile(join(dir, 'src', 'other.ts'), '// mentions alpha here\nnothing else\n', 'utf8');
  await writeFile(join(dir, 'README.md'), '# Project\nAlpha is the codename\n', 'utf8');
  // 凭据：含同样的词，绝不该出现在结果里
  await writeFile(join(dir, 'config.json'), '{"search":{"apiKey":"alpha-secret-key"}}\n', 'utf8');
  await writeFile(join(dir, '.env'), 'TOKEN=***\n', 'utf8');
  await writeFile(join(dir, 'input', 'cookies.txt'), 'alpha\n', 'utf8');
  // 忽略目录与二进制
  await writeFile(join(dir, 'node_modules', 'pkg', 'index.js'), 'alpha in dependency\n', 'utf8');
  await writeFile(join(dir, '.git', 'HEAD'), 'alpha in git\n', 'utf8');
  await writeFile(join(dir, 'src', 'blob.png'), 'alpha in image\n', 'utf8');
  return dir;
}

describe('SearchContentTool', () => {
  it('返回 "路径:行号: 行内容"', async () => {
    const dir = await tree();
    const r = await new SearchContentTool({ root: dir }).execute({ query: 'alpha' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('src/app.ts:1:');
      expect(r.data).toContain('src/other.ts:1:');
      expect(r.data).toContain('README.md:2:');
      expect(r.data).toContain('3 条命中');
    }
  });

  it('凭据文件一条都不出现（apiKey 泄漏面）', async () => {
    const dir = await tree();
    const r = await new SearchContentTool({ root: dir }).execute({ query: 'alpha' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).not.toContain('alpha-secret-key');
      expect(r.data).not.toContain('config.json:');
      expect(r.data).not.toContain('.env:');
      expect(r.data).not.toContain('cookies.txt:');
      expect(r.data).toContain('跳过 3 个含凭据的文件');   // 明说了跳过，不静默
    }
  });

  it('搜 apiKey 也搜不到密钥本身——这条是读侧拉黑的同一条理由', async () => {
    const dir = await tree();
    const r = await new SearchContentTool({ root: dir }).execute({ query: 'apiKey' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toContain('无命中');
      expect(r.data).not.toContain('alpha-secret-key');
    }
  });

  it('跳过依赖目录与 .git；二进制按扩展名跳过', async () => {
    const dir = await tree();
    const r = await new SearchContentTool({ root: dir }).execute({ query: 'alpha' }, ctx);
    if (!r.ok) {throw new Error('应成功');}
    expect(r.data).not.toContain('node_modules');
    expect(r.data).not.toContain('.git/');
    expect(r.data).not.toContain('blob.png');
  });

  it('大小写：默认不敏感，case_sensitive 后严格', async () => {
    const dir = await tree();
    const tool = new SearchContentTool({ root: dir });
    const loose = await tool.execute({ query: 'ALPHA' }, ctx);
    if (!loose.ok) {throw new Error('应命中');}
    expect(loose.data).toContain('src/app.ts:1:');

    const strict = await tool.execute({ query: 'ALPHA', case_sensitive: true }, ctx);
    if (!strict.ok) {throw new Error('无命中也应成功返回');}
    expect(strict.data).toContain('无命中');
  });

  it('glob 按文件名子串缩小范围', async () => {
    const dir = await tree();
    const r = await new SearchContentTool({ root: dir }).execute({ query: 'alpha', glob: 'other' }, ctx);
    if (!r.ok) {throw new Error('应成功');}
    expect(r.data).toContain('src/other.ts:1:');
    expect(r.data).not.toContain('src/app.ts');
  });

  it('命中上限生效并在报告里说明可能还有', async () => {
    const dir = await root2();
    const lines = Array.from({ length: 40 }, (_unused, i) => `alpha line ${i}`).join('\n');
    await writeFile(join(dir, 'many.txt'), `${lines}\n`, 'utf8');
    const r = await new SearchContentTool({ root: dir }).execute({ query: 'alpha', max_results: 5 }, ctx);
    if (!r.ok) {throw new Error('应成功');}
    expect(r.data.split('\n').filter((l) => l.includes('many.txt:')).length).toBe(5);
    expect(r.data).toContain('已达 5 条上限');
  });

  it('无命中时给可操作的下一步，而不是一句"无"', async () => {
    const dir = await tree();
    const r = await new SearchContentTool({ root: dir }).execute({ query: 'zzz-nothing-here' }, ctx);
    if (!r.ok) {throw new Error('应成功');}
    expect(r.data).toContain('无命中');
    expect(r.data).toContain('大小写');
    expect(r.data).toContain('已扫 ');
  });

  it('限定 path 只在子树里搜', async () => {
    const dir = await tree();
    const r = await new SearchContentTool({ root: dir }).execute({ query: 'alpha', path: 'src' }, ctx);
    if (!r.ok) {throw new Error('应成功');}
    expect(r.data).toContain('src/app.ts:');
    expect(r.data).not.toContain('README.md:');
  });

  it('path 越界拒绝、query 过短拒绝', async () => {
    const dir = await tree();
    const tool = new SearchContentTool({ root: dir });
    expect((await tool.execute({ query: 'alpha', path: '../..' }, ctx)).ok).toBe(false);
    expect((await tool.execute({ query: 'a' }, ctx)).ok).toBe(false);       // min(2)
    expect((await tool.execute({ query: 'alpha', maxResults: 3 }, ctx)).ok).toBe(false);  // 驼峰旧键
  });
});

async function root2(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'myharness-grep2-'));
  created.push(dir);
  return dir;
}
