/**
 * platform-tool.ts —— 平台页面的结构化取证工具
 *
 * 面向 YouTube / 抖音 / 微博 / B 站这类"具体条目"问题：从页面标记里直接取标题、作者、
 * 播放数与图片地址，而不是让模型在几万字符的正文里找，也不是拿频道简介猜具体视频。
 * 通道拿不到时响亮失败并附不猜测纪律——比给一个"最有把握的判断"更有价值。
 */
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { formatPlatformMetadata, parsePlatformMetadata } from '../../adapters/platform-metadata.js';
import { parseToolArgs } from '../support/tool-args.js';
import { deadlineSignal, FetchPolicyError, safeFetch } from '../support/safe-fetch.js';

export const platformExtractParameters = z.object({
  url: z.string().url().describe('平台上的具体条目页面链接（视频/微博/帖子页）'),
  timeout_ms: z.number().int().min(5_000).max(60_000).default(20_000).optional(),
});

export type PlatformExtractArgs = z.infer<typeof platformExtractParameters>;

export interface PlatformExtractToolOptions {
  readonly viaProxy?: boolean;
  readonly fetchImpl?: typeof fetch;
}

const NO_GUESS = '不可根据频道定位或账号简介推断具体条目，禁止猜测；请如实报无法核实，或换搜索快照/其他来源。';

export class PlatformExtractTool implements Tool {
  readonly name = 'platform-extract';
  readonly concurrency = 'parallel' as const;
  readonly description = '从 YouTube/抖音/微博/B站的具体条目标题、作者、播放数与页面图片地址；登录墙或 502 时如实报不可核实，禁止猜测。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(platformExtractParameters);

  private readonly viaProxy: boolean;
  private readonly fetchImpl?: typeof fetch | undefined;

  constructor(options: PlatformExtractToolOptions = {}) {
    this.viaProxy = options.viaProxy ?? false;
    this.fetchImpl = options.fetchImpl;
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(platformExtractParameters, args);
    if (!parsed.ok) {return parsed;}
    const { url, timeout_ms = 20_000 } = parsed.data;
    const unreachable = { host: new URL(url).hostname.toLowerCase() };

    let response: Response;
    try {
      response = await safeFetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: deadlineSignal(timeout_ms, context.signal),
      }, { viaProxy: this.viaProxy, ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}) });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `${error instanceof FetchPolicyError ? '策略拒绝' : '取回失败'}：${reason}。${NO_GUESS}`,
        errorKind: error instanceof FetchPolicyError ? 'policy' : 'network', unreachable };
    }
    if (!response.ok) {
      const kind = response.status === 401 || response.status === 403 || response.status === 429 ? 'policy' : 'network';
      return { ok: false, error: `HTTP ${response.status}（${response.statusText}）。${NO_GUESS}`, errorKind: kind, unreachable };
    }
    const html = await response.text();
    const meta = parsePlatformMetadata(html, response.url || url);
    if (meta.blockers.includes('登录墙') || meta.blockers.includes('风控/验证码')) {
      return { ok: false, error: `页面返回${meta.blockers.join('、')}，无法核对具体条目。${NO_GUESS}`, errorKind: 'policy', unreachable };
    }
    if (meta.title === undefined && meta.images.length === 0) {
      return { ok: false, error: `页面没有可提取的结构化元数据（可能是空壳或反爬页）。${NO_GUESS}`, errorKind: 'empty', unreachable };
    }
    return { ok: true, data: formatPlatformMetadata(meta) };
  }
}
