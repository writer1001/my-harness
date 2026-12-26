/**
 * file-download-tool.ts —— 直链文件下载
 *
 * 音频、视频、文档、压缩包这类二进制资源不能走 web-fetch：那会把字节读成文本，
 * 二进制就成了乱码。这个工具把响应流式写盘，整份文件从不进内存，所以大文件也安全，
 * 超出设定上限时中断并删掉半成品。拿到的是网页而非直链则直接拒绝，指引改用抓取。
 *
 * 护栏全部复用横切组件，本工具不重写任何一条：逐跳校验地址的取回函数、先于一切网络
 * 动作与账本复用的站点规则判定、只在项目根内落盘的路径闸门。落点由布局规则决定，
 * 成功后记一笔账，同一地址已经下过就直接复用而不重抓。
 */
import { mkdir, open, rm, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, RobotsPolicyMode, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { findExistingDownload, appendManifest } from '../support/manifest.js';
import { classifyKind, isInsideOutputRoot, OUTPUT_ROOT, planOutputPath, sanitizeJob } from '../support/output-layout.js';
import { safeRelativeFilename, withinRoot } from '../support/path-safety.js';
import { FetchPolicyError, deadlineSignal, safeFetch } from '../support/safe-fetch.js';
import { discardBody } from '../support/safe-body.js';
import { AGENT_UA, RobotsCache } from '../support/robots.js';
import { formatBytes } from '../../../utils/format.js';
import { parseToolArgs } from '../support/tool-args.js';
import { aborted } from '../../../utils/abort.js';

/** 复用命中的回报前缀：bulk-fetch 据此结构化归类，不再靠文案子串搜索（跨文件契约同处定义）。 */
export const REUSE_NOTICE_PREFIX = '已下过，复用现有文件';

/** 单次下载请求的缺省超时（毫秒）。 */
const DEFAULT_TIMEOUT_MS = 300_000;
/** 流式写盘与记账的余量：Tool 截止 = 请求超时 + 本余量。 */
const TOOL_CHAIN_MARGIN_MS = 60_000;

export const fileDownloadParameters = z.object({
  url: z.string().describe('待下载的绝对 http(s) 直链 URL（如 .mp3/.mp4/.pdf/.zip 的资源地址）'),
  filename: safeRelativeFilename('显式指定保存路径（相对项目根）；省略则按类型自动归位到 output/<类型>/')
    .optional(),
  job: z.string().min(1).optional()
    .describe('批量任务名：同批产物聚到 output/jobs/<任务>/<类型>/，与零散产物分开'),
  max_mb: z.number().min(1).max(2048).default(200).optional()
    .describe('文件大小上限（MB），超限中断下载并删除半成品，默认 200'),
  overwrite: z.boolean().default(false).optional()
    .describe('该 URL 已下载过时是否重下，默认 false（复用已有文件）'),
});

export type FileDownloadToolArgs = z.infer<typeof fileDownloadParameters>;

export interface FileDownloadToolOptions {
  readonly root?: string;       // 项目根，默认 projectRoot()
  /** 下载总时限；缺省取构造函数的默认值。 */
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly robotsDefault: RobotsPolicyMode; // 礼貌策略（装配层由 config crawl.robots 注入）
  readonly viaProxy: boolean;   // 装配层注入：已知走代理，SSRF 只按字面量判（见 private-ip）
}

export class FileDownloadTool implements Tool {
  readonly name = 'file-download';
  readonly description =
    '下载直链文件（音频/视频/文档/压缩包等），按类型自动归入 output/<类型>/；批量任务传 job '
    + '聚到 output/jobs/<任务>/<类型>/。带大小上限；同一 URL 重复下载会被复用；HTML 会被拒绝。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(fileDownloadParameters);
  readonly timeoutMs: number;        // 单次 execute 挂钟截止（Tool 契约）：请求 + 写盘余量
  readonly requestTimeoutMs: number; // 网络阶段截止（装配项 timeoutMs）

  private readonly root: string;
  private readonly doFetch: typeof fetch;
  private readonly robotsDefault: RobotsPolicyMode;
  private readonly viaProxy: boolean;
  private readonly robots: RobotsCache;

  constructor(options: FileDownloadToolOptions) {
    this.root = resolve(options.root ?? projectRoot());
    // Tool.timeoutMs：请求截止 + 流式写盘/记账余量（写盘本身不设挂钟，逐块有取消检查）。
    this.timeoutMs = (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) + TOOL_CHAIN_MARGIN_MS;
    this.requestTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.doFetch = options.fetchImpl ?? fetch;
    this.robotsDefault = options.robotsDefault;
    this.viaProxy = options.viaProxy;
    this.robots = new RobotsCache({ fetchImpl: this.doFetch, viaProxy: this.viaProxy });
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(fileDownloadParameters, args);
    if (!parsed.ok) {return parsed;}
    const { url, filename, job, max_mb = 200, overwrite = false } = parsed.data;

    // 显式文件名先校验（越界就别浪费一次下载）；未给则在拿到 content-type 后再规划。
    if (filename !== undefined) {
      const explicit = withinRoot(this.root, filename);
      if (!explicit.ok) {return explicit;}
    }

    // robots 检查先于一切网络动作与清单复用（旧副本不得绕门禁，同 web-fetch 的缓存口径）。
    // 不做 Crawl-delay 节流：那是爬取循环的节奏约束，单文件下载一次即止。
    if (this.robotsDefault === 'respect' && URL.canParse(url)) {
      const originUrl = new URL(url);
      if (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') {
        const policy = await this.robots.policy(originUrl.origin);
        if (!policy.allowed(originUrl.pathname + originUrl.search)) {
          return { ok: false, error: `被 robots.txt 拒绝下载：${url}（站点声明禁抓，请换来源或经 web-search 找替代）` };
        }
      }
    }

    // 去重：清单里有同 URL 且文件仍在，直接复用，不重下（除非 overwrite）。
    if (filename === undefined && !overwrite) {
      const existing = await findExistingDownload(this.root, url);
      if (existing !== undefined) {
        const bytes = (await stat(resolve(this.root, existing.path)).catch(() => undefined))?.size ?? 0;
        return { ok: true, data: `${REUSE_NOTICE_PREFIX} → ${existing.path}（${formatBytes(bytes)}；如需重下传 overwrite=true）` };
      }
    }

    const maxBytes = max_mb * 1024 * 1024;
    let response: Response;
    try {
      response = await safeFetch(url, {
        method: 'GET',
        headers: { 'User-Agent': AGENT_UA, Accept: '*/*' },
        signal: deadlineSignal(this.requestTimeoutMs, context.signal),
      }, { fetchImpl: this.doFetch, viaProxy: this.viaProxy });
    } catch (error: unknown) {
      if (error instanceof FetchPolicyError) {
        return { ok: false, error: error.message };
      }
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Network Error: ${reason}` };
    }

    if (!response.ok) {
      await discardBody(response);
      return { ok: false, error: `HTTP ${response.status} ${response.statusText}` };
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/html')) {
      await discardBody(response);
      return {
        ok: false,
        error: 'URL 返回的是 HTML 页面而非文件直链。网页正文用 web-fetch；'
             + '媒体资源需从页面/接口中找到真实直链（或用 media-download）再下载。',
      };
    }
    // 服务端已声明体积超限就别再收流了：省下一次必然被丢弃的传输（声明可缺省或谎报，
    // 所以这只是优化，真正的闸门仍是下面的逐块计数）。
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > maxBytes) {
      await discardBody(response);
      return { ok: false, error: `文件声明体积 ${formatBytes(declared)} 超过上限 ${max_mb}MB，未开始下载` };
    }
    if (response.body === null) {
      return { ok: false, error: '响应体为空，无可下载内容' };
    }

    const relPath = filename ?? planOutputPath({ filename: baseFromUrl(url), contentType, ...(job !== undefined ? { job } : {}) });
    // 显式路径不得绕开布局：产物只进 output/，否则会落在面板与治理都看不见的目录里。
    if (filename !== undefined && !isInsideOutputRoot(relPath)) {
      return { ok: false, error: `Invalid arguments: filename 必须落在 ${OUTPUT_ROOT}/ 下（如 output/images/x.png）；省略 filename 会按类型自动归位` };
    }
    const loc = withinRoot(this.root, relPath);
    if (!loc.ok) {return loc;}
    const target = loc.target;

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
        // 运行级取消：中断流读并清半成品——与超限中断走同一套善后。
        if (aborted(context.signal)) {
          await reader.cancel().catch(() => {});
          await handle.close();
          handle = undefined;
          await rm(target, { force: true }).catch(() => {});
          return { ok: false, error: '下载已取消（用户中断），半成品已清理' };
        }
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
      await appendManifest(this.root, {
        at: new Date().toISOString(),
        via: 'file-download',
        url,
        path: relPath,
        bytes: written,
        kind: classifyKind(basename(relPath), contentType),
        // 记清洗后的 job，与目录名保持一致（账本和货架同名）。
        ...(job !== undefined ? { job: sanitizeJob(job) } : {}),
        ...(contentType !== '' ? { contentType } : {}),
        session: context.sessionId,
      });
      return { ok: true, data: `已下载 ${formatBytes(written)}（${contentType || '未知类型'}）→ ${relPath}` };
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

/** 从 URL 取裸文件名；拿不到就用时间戳名（归位由 planOutputPath 负责）。 */
function baseFromUrl(url: string): string {
  let base = '';
  try {
    base = basename(decodeURIComponent(new URL(url).pathname));
  } catch {
    base = '';
  }
  return base === '' ? `download-${Date.now()}` : base;
}
