/**
 * multi-patch.test.ts —— file-edit 的批量补丁与 AGENTS.md 注入提取
 *
 * 钉两条新机制的契约：
 * - multi-replace 的原子性：任一处不唯一即整体失败，文件一字不动；
 * - AGENTS.md 提取只取通用工程德性节，不取仓库开发专属节。
 */
import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEditTool } from '../../src/implementations/tools/fs/file-edit-tool.js';
import { extractAgentsMdSections } from '../../src/implementations/agents-md/store.js';

const ctx = { sessionId: 't' };

describe('file-edit multi-replace', () => {
  it('多处修改一次提交，原子应用', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'multi-patch-'));
    try {
      await writeFile(join(dir, 'a.txt'), 'alpha\nbeta\ngamma\ndelta\n', 'utf8');
      const tool = new FileEditTool({ root: dir });
      const result = await tool.execute({
        filename: 'a.txt',
        mode: 'multi-replace',
        new_string: '',
        patches: [
          { old_string: 'alpha', new_string: 'ALPHA' },
          { old_string: 'gamma', new_string: 'GAMMA' },
        ],
      }, ctx);
      expect(result.ok).toBe(true);
      const content = await readFile(join(dir, 'a.txt'), 'utf8');
      expect(content).toBe('ALPHA\nbeta\nGAMMA\ndelta\n');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('任一处不唯一即整体失败，文件一字不动', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'multi-patch-'));
    try {
      const original = 'alpha\nbeta\ngamma\nbeta\n';
      await writeFile(join(dir, 'a.txt'), original, 'utf8');
      const tool = new FileEditTool({ root: dir });
      const result = await tool.execute({
        filename: 'a.txt',
        mode: 'multi-replace',
        new_string: '',
        patches: [
          { old_string: 'alpha', new_string: 'ALPHA' },
          { old_string: 'beta', new_string: 'BETA' }, // 出现两次：歧义
        ],
      }, ctx);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.error).toContain('2 次');
      // 原子性：第一处本来能改，但整体失败后文件不动。
      expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe(original);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('命中区间重叠时拒绝', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'multi-patch-'));
    try {
      await writeFile(join(dir, 'a.txt'), 'abcdef\n', 'utf8');
      const tool = new FileEditTool({ root: dir });
      const result = await tool.execute({
        filename: 'a.txt',
        mode: 'multi-replace',
        new_string: '',
        patches: [
          { old_string: 'abcd', new_string: 'X' },
          { old_string: 'cdef', new_string: 'Y' }, // 与上一处重叠
        ],
      }, ctx);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.error).toContain('重叠');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('AGENTS.md 提取', () => {
  const sample = [
    '# Project',
    '## What this project is',
    '仓库开发专属内容，不应被提取。',
    '## Documentation style',
    '写完整的句子。',
    '## Commands',
    'pnpm test 跑全部。',
    '## Comment convention',
    '注释描述当前契约。',
    '## Extension point',
    '插件扩展说明，不应被提取。',
  ].join('\n');

  it('只取通用工程德性节，保持文件内顺序', () => {
    const sections = extractAgentsMdSections(sample);
    expect(sections.map((s) => s.title)).toEqual(['Documentation style', 'Comment convention']);
    expect(sections[0]?.body).toContain('写完整的句子');
    expect(sections[1]?.body).toContain('注释描述当前契约');
    // 不取仓库开发专属节。
    expect(sections.some((s) => s.title === 'What this project is')).toBe(false);
    expect(sections.some((s) => s.title === 'Commands')).toBe(false);
    expect(sections.some((s) => s.title === 'Extension point')).toBe(false);
  });

  it('缺失的节跳过，一节都没有时返回空数组', () => {
    expect(extractAgentsMdSections('# Only\n## Other\n内容')).toEqual([]);
  });
});
