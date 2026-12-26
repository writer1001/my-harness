/**
 * projection-consistency.test.ts —— 发送投影与工具自身契约的一致性围栏
 *
 * 钉两件事，都是"配置写了但什么也没发生"或"两处各砍一刀"的静默失效：
 * ① previewChars 的键必须是 RETENTION 里登记过的工具名——写错一个字母，投影层
 *    的 Object.hasOwn 查不到就静默不限幅，配置文件看起来像生效了。
 * ② 自带分页/定位契约的工具（find、offset）不得再被投影砍一刀：那会造成
 *    "工具把正文截到 N 字，投影又把 N 字砍回 M 字"的双重真相——模型按工具的说法
 *    去 offset 翻页，翻到的却是不完整窗口，只能重取，白烧轮次。
 *    无分页契约的工具（web-render 重开浏览器代价高、shell 不缓存）仍由投影兜体积，
 *    那是它唯一的限幅处，属正当用法。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseJsonc } from '../../src/utils/jsonc.js';
import { RETENTION } from '../../src/core/agent-loop/fold.js';
import { fetchParameters } from '../../src/implementations/tools/web/fetch-tool.js';

const profileDir = 'profiles';
/** 工具自己提供"取回后文"手段的名字：投影再砍即制造两处真相。 */
const SELF_PAGED = new Set(['web-fetch', 'file-read', 'document-read', 'input-read']);

interface ProjectionFile { readonly name: string; readonly previewChars: Readonly<Record<string, number>> }

function projections(): readonly ProjectionFile[] {
  return readdirSync(profileDir)
    .filter((n) => n.endsWith('.json'))
    .map((n) => {
      const doc = parseJsonc(readFileSync(join(profileDir, n), 'utf8')) as { toolProjection?: { previewChars?: Record<string, number> } };
      return { name: n, previewChars: doc.toolProjection?.previewChars ?? {} };
    });
}

describe('角色投影配置的一致性', () => {
  it('至少有角色配了 previewChars（否则本测试是空跑）', () => {
    expect(projections().some((p) => Object.keys(p.previewChars).length > 0)).toBe(true);
  });

  it('① previewChars 的每个键都是 RETENTION 登记过的工具名', () => {
    for (const profile of projections()) {
      for (const tool of Object.keys(profile.previewChars)) {
        expect(RETENTION, `${profile.name} 的 previewChars 键 "${tool}" 不在 RETENTION 表里（拼错即静默失效）`)
          .toHaveProperty(tool);
      }
    }
  });

  it('② 自带分页契约的工具不出现在任何角色的 previewChars 里', () => {
    for (const profile of projections()) {
      for (const tool of Object.keys(profile.previewChars)) {
        expect(SELF_PAGED, `${profile.name} 用 previewChars 砍了 ${tool}：该工具已有 find/offset 契约，两处各截一次会让模型按不完整窗口翻页`)
          .not.toContain(tool);
      }
    }
  });

  it('web-fetch 的默认窗口与单次上界自洽（默认值与上界都由 schema 守住）', () => {
    const ok = fetchParameters.safeParse({ url: 'https://example.com', max_chars: 30_000 });
    expect(ok.success).toBe(true);
    if (ok.success) {expect((ok.data as { max_chars?: number }).max_chars).toBe(30_000);}

    // 缺省值：模型不传就只给 8 千字（降 token 的主力旋钮，必须钉住）。
    const omitted = fetchParameters.safeParse({ url: 'https://example.com' });
    expect(omitted.success && (omitted.data as { max_chars?: number }).max_chars).toBe(8_000);

    // 上界之外的请求在参数校验层就被拒（而不是默默多灌十万字进窗口）。
    expect(fetchParameters.safeParse({ url: 'https://example.com', max_chars: 200_000 }).success).toBe(false);
  });
});
