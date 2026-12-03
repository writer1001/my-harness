/**
 * file-download-tool.ts —— 直链文件下载（音频/视频/文档/压缩包等二进制资源）
 *
 * 与 web-fetch 的分工：web-fetch 把响应读成文本（二进制会成乱码），本工具把响应体
 * 流式写盘，支撑大文件。护栏：safeFetch（逐跳 SSRF）+ path-safety（落盘限项目根内）
 * + 大小上限（超限中断并清理半成品）+ HTML 拒绝（网页请走 web-fetch）。
 */
import { mkdir, open, rm } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../types/index.js';
import { zodSchemaToToolParameters } from '../../utils/zod-to-schema.js';
import { projectRoot } from '../../utils/project-root.js';
import { resolveWithin, safeRelativeFilename } from './path-safety.js';
import { FetchPolicyError, safeFetch } from './safe-fetch.js';

export const fileDownloadToolParameters = z.object({
  url: z.string().describe('待下载的绝对 http(s) 直链 URL（如 .mp3/.mp4/.pdf/.zip 的资源地址）'),
  filename: safeRelativeFilename('保存路径（相对项目根，建议 output/ 前缀），如 "output/media/song.mp3"；缺省用 URL 原名存到 output/ 下')
    .optional(),
  max_mb: z.number().min(1).max(2048).default(200).optional()
    .describe('文件大小上限（MB），超限中断下载并删除半成品，默认 200'),
});

export type FileDownloadToolArgs = z.infer<typeof fileDownloadToolParameters>;

export interface FileDownloadToolOptions {
  readonly root?: string;       // 项目根，默认 projectRoot()
  readonly timeoutMs?: number;  // 下载总时限，默认 300 秒
  readonly fetchImpl?: typeof fetch;
}

export class FileDownloadTool implements Tool {
  readonly name = 'file-download';
  readonly description =
    '下载直链文件（音频/视频/文档/压缩包等）保存到项目内，默认 output/ 下。'
    + '带大小上限；HTML 页面会被拒绝（网页正文请走 web-fetch）。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(fileDownloadToolParameters);
  readonly timeoutMs: number;

  private readonly root: string;
  private readonly doFetch: typeof fetch;

  constructor(options: FileDownloadToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.doFetch = options.fetchImpl ?? fetch;
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = fileDownloadToolParameters.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: `Invalid arguments: ${parsed.error.message}` };
    }
    const { url, filename, max_mb = 200 } = parsed.data;

    const relPath = filename ?? defaultFilename(url);
    const target = resolveWithin(this.root, relPath);
    if (target === undefined) {
      return { ok: false, error: `Invalid arguments: "${relPath}" 越出了项目根目录` };
    }

    const maxBytes = max_mb * 1024 * 1024;
    let response: Response;
    try {
      response = await safeFetch(url, {
        method: 'GET',
        headers: { Accept: '*/*' },
        signal: AbortSignal.timeout(this.timeoutMs),
      }, this.doFetch);
    } catch (error: unknown) {
      if (error instanceof FetchPolicyError) {
        return { ok: false, error: error.message };
      }
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Network Error: ${reason}` };
    }

    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status} ${response.statusText}` };
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/html')) {
      return {
        ok: false,
        error: 'URL 返回的是 HTML 页面而非文件直链。网页正文用 web-fetch；'
             + '媒体资源需从页面/接口中找到真实直链（或以 shell 调 yt-dlp 解析）再下载。',
      };
    }
    if (response.body === null) {
      return { ok: false, error: '响应体为空，无可下载内容' };
    }

    // 流式写盘：逐块落文件并计数，超限中断——绝不把整份文件读进内存。
    let written = 0;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await mkdir(dirname(target), { recursive: true });
      handle = await open(target, 'w');
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {break;}
        if (value === undefined) {continue;}
        written += value.byteLength;
        if (written > maxBytes) {
          await reader.cancel();
          await handle.close();
          handle = undefined;
          await rm(target, { force: true });
          return { ok: false, error: `文件超过上限 ${max_mb}MB，已中断并删除半成品` };
        }
        await handle.write(value);
      }
      await handle.close();
      handle = undefined;
      return { ok: true, data: `已下载 ${formatSize(written)}（${contentType || '未知类型'}）→ ${relPath}` };
    } catch (error: unknown) {
      if (handle !== undefined) {
        await handle.close().catch(() => {});
        await rm(target, { force: true }).catch(() => {});
      }
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Download Error: ${reason}` };
    }
  }
}

/** 从 URL 推导默认保存名；名字不合安全规则时退回时间戳名。 */
function defaultFilename(url: string): string {
  let base = '';
  try {
    base = basename(decodeURIComponent(new URL(url).pathname));
  } catch {
    base = '';
  }
  return /^[A-Za-z0-9._-]+$/.test(base) ? `output/${base}` : `output/download-${Date.now()}`;
}

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}