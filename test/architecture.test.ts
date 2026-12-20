/**
 * architecture.test.ts —— AGENTS.md 硬边界的机器守卫
 *
 * 为什么需要：这些边界此前只写在文档里，靠 review 拦（本轮就出现过"文档说只依赖接口、
 * 代码 import 了实现层"与"面板白名单只判原始串首段"两类漂移）。可机械检查的规则就该有测试，
 * 否则文档会慢慢变成愿望清单。
 * 口径是**黑名单式禁止方向**（只钉红线），不列全量依赖表——避免因无关搬迁而误报。
 */
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

/** 递归收集 src 下的 .ts（排除 .d.ts），返回相对 SRC 的路径。 */
async function tsFiles(rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(SRC, rel), { withFileTypes: true })) {
    const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {out.push(...await tsFiles(relPath)); continue;}
    if (relPath.endsWith('.ts') && !relPath.endsWith('.d.ts')) {out.push(relPath);}
  }
  return out;
}

/** 本文件内 import 到的 src 内相对路径（包与 node 内置忽略）。 */
function importedTargets(file: string, source: string): string[] {
  const fromDir = dirname(file);
  const targets: string[] = [];
  for (const match of source.matchAll(/from\s+'([^']+)'/g)) {
    const spec = match[1];
    if (spec === undefined || !spec.startsWith('.')) {continue;}
    const abs = resolve(SRC, fromDir, spec).replace(/\.js$/, '');
    const rel = relative(SRC, abs).replaceAll('\\', '/');
    if (!rel.startsWith('..')) {targets.push(rel);}
  }
  return targets;
}

/** 顶层目录 → 不得依赖的其他顶层目录（panel/cli/app 是三个呈现面，处在最上层）。 */
const FORBIDDEN: Readonly<Record<string, readonly string[]>> = {
  types: ['utils', 'config', 'trace', 'core', 'implementations', 'preset', 'app', 'cli', 'panel'],
  utils: ['config', 'trace', 'core', 'implementations', 'preset', 'app', 'cli', 'panel'],
  core: ['config', 'trace', 'preset', 'app', 'cli', 'panel'],
  config: ['core', 'trace', 'implementations', 'preset', 'app', 'cli', 'panel'],
  trace: ['config', 'core', 'preset', 'app', 'cli', 'panel'],
  implementations: ['config', 'trace', 'core', 'preset', 'app', 'cli', 'panel'],
  preset: ['app', 'cli', 'panel'],
  // 离线指标层只认 types/utils/trace，不碰配置、内核、实现与三个呈现面；
  // 它由 cli/panel 单向消费，反向依赖会把纯计算层拖进装配细节。
  observability: ['config', 'core', 'preset', 'app', 'cli', 'panel', 'implementations', 'bench'],
  app: ['panel'],
  cli: ['panel'],
};

describe('依赖方向', () => {
  it('没有反向依赖（下层不知道上层，types/utils 保持零上层知识）', async () => {
    const violations: string[] = [];
    for (const file of await tsFiles()) {
      const banned = FORBIDDEN[file.split('/')[0] ?? ''];
      if (banned === undefined) {continue;}             // panel 与 main.ts 在最上层，可向下取用
      const source = await readFile(join(SRC, file), 'utf8');
      for (const target of importedTargets(file, source)) {
        if (banned.includes(target.split('/')[0] ?? '')) {violations.push(`${file} → ${target}`);}
      }
    }
    expect(violations, `反向依赖：\n${violations.join('\n')}`).toEqual([]);
  });

  it('core 只碰 session 契约与消息工厂，不碰 provider/tool/cache', async () => {
    const violations: string[] = [];
    for (const file of await tsFiles()) {
      if (!file.startsWith('core/')) {continue;}
      const source = await readFile(join(SRC, file), 'utf8');
      for (const target of importedTargets(file, source)) {
        if (target.startsWith('implementations/') && !target.startsWith('implementations/session')) {
          violations.push(`${file} → ${target}`);
        }
      }
    }
    expect(violations, `core 依赖了具体实现：\n${violations.join('\n')}`).toEqual([]);
  });
});

describe('响应体处置', () => {
  it('丢弃只有一个出口：不得出现就地 .body?.cancel()', async () => {
    const offenders: string[] = [];
    for (const file of await tsFiles()) {
      if (file === 'implementations/tools/support/safe-body.ts') {continue;}
      const source = await readFile(join(SRC, file), 'utf8');
      if (/\.body\??\.cancel\(/.test(source)) {offenders.push(file);}
    }
    expect(offenders, `绕过 discardBody 自行丢弃响应体：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('用到 safeFetch 的模块必须同时引入一种收尾方式（读光或丢弃）', async () => {
    const offenders: string[] = [];
    for (const file of await tsFiles()) {
      const source = await readFile(join(SRC, file), 'utf8');
      if (!/safeFetch\(/.test(source) || !/await safeFetch\(|= await safeFetch/.test(source)) {continue;}
      if (/discardBody|readCappedText|excerptBody|await response\.text\(\)/.test(source)) {continue;}
      offenders.push(file);
    }
    expect(offenders, `取回响应却没有收尾手段：\n${offenders.join('\n')}`).toEqual([]);
  });
});

describe('输出与配色纪律', () => {
  it('只有 utils/logger 写 stdout/stderr', async () => {
    const offenders: string[] = [];
    for (const file of await tsFiles()) {
      if (file === 'utils/logger.ts') {continue;}
      const source = await readFile(join(SRC, file), 'utf8');
      if (/process\.(stdout|stderr)\.write\(/.test(source)) {offenders.push(file);}
    }
    expect(offenders, `绕过 logger 直写 stdio：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('补位色（cream/sun/salmon/coral/mint/steel）只在调色板里定义，不参与呈现', async () => {
    const banned = ['cream', 'sun', 'salmon', 'coral', 'mint', 'steel'];
    const offenders: string[] = [];
    for (const file of await tsFiles()) {
      if (file === 'utils/logger.ts') {continue;}
      const source = await readFile(join(SRC, file), 'utf8');
      // 只拦真正的取用形态：Style.xxx( 或 var(--xxx)；散文注释里提"禁用哪些色"是允许的
      const used = banned.filter((c) => new RegExp(`Style\\.${c}\\(`).test(source));
      if (used.length > 0) {offenders.push(`${file}: ${used.join(', ')}`);}
    }
    expect(offenders, `呈现层使用了禁用色：\n${offenders.join('\n')}`).toEqual([]);
  });
});

describe('面板安全闸门', () => {
  it('绑定回环，且 Host 与写请求来源都要校验', async () => {
    const server = await readFile(join(SRC, 'panel/server.ts'), 'utf8');
    expect(server).toMatch(/\.listen\(\s*port\s*,\s*'127\.0\.0\.1'\s*,/);
    expect(server).not.toMatch(/\.listen\(\s*port\s*\)/);          // 不得省略 host
    expect(server).not.toMatch(/\.listen\(\s*port\s*,\s*['"]0\.0\.0\.0/);
    expect(server).toContain('LOOPBACK_HOSTS');
    expect(server).toContain('rejectForeign');
    expect(server).toMatch(/sec-fetch-site|'origin'/);
  });

  it('文件白名单判定只有一处，且作用在归一化落点上', async () => {
    // 按**目录**统计而不是盯某个文件：闸门原本住在 api.ts，拆成领域文件后单文件断言会误报，
    // 更糟的是它本来就看不见别处偷偷写的第二处。"只有一处"是全局性质，就该全局测。
    let topChecks = 0;
    let rootChecks = 0;
    const offenders: string[] = [];
    for (const file of await tsFiles('panel')) {
      const source = await readFile(join(SRC, file), 'utf8');
      topChecks += (source.match(/ALLOWED_TOP\.has\(/g) ?? []).length;
      rootChecks += (source.match(/withinRoot\(ctx\.root/g) ?? []).length;
      if (/ALLOWED_TOP\.has\([^)]*relPath\.split/.test(source)) {offenders.push(file);}
    }
    expect(topChecks, '顶层白名单判定不止一处，闸门会各说各话').toBe(1);
    expect(rootChecks, '项目根判定不止一处').toBe(1);
    // 原始串第一段判定制（历史缺陷根因）不得复活
    expect(offenders, `按原始路径首段判白名单：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('markdown 只能经 sanitize 渲染，页面带 CSP', async () => {
    const offenders: string[] = [];
    for (const file of await tsFiles('panel')) {
      if (file === 'panel/sanitize.ts') {continue;}
      const source = await readFile(join(SRC, file), 'utf8');
      if (/from 'marked'/.test(source)) {offenders.push(file);}
    }
    expect(offenders, `面板绕过净化层 import marked：\n${offenders.join('\n')}`).toEqual([]);
    const views = await readFile(join(SRC, 'panel/views.ts'), 'utf8');
    expect(views).toContain('Content-Security-Policy');
    expect(views).toContain("default-src 'none'");
  });

  it('HTML 转义只有一处实现，且盖住单引号', async () => {
    // 视图层曾自带一份同名的 esc()，与 sanitize.escapeHtml 差一个单引号：同一件事两处定义，
    // 一改一漏就出现"净化层说三道闸都收在本文件"与实际不符。这类"只有一处"是全局性质，按目录测。
    const offenders: string[] = [];
    for (const file of await tsFiles('panel')) {
      const source = await readFile(join(SRC, file), 'utf8');
      const hits = (source.match(/replaceAll\('&',\s*'&amp;'\)/g) ?? []).length;
      if (file === 'panel/sanitize.ts') {
        expect(hits, '转义实现不得从 sanitize.ts 挪走').toBe(1);
        expect(source).toMatch(/replaceAll\("'",\s*'&#39;'\)/);
      } else if (hits > 0) {offenders.push(file);}
    }
    expect(offenders, `面板里又写了一份转义：\n${offenders.join('\n')}`).toEqual([]);
  });

});
