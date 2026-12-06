/**
 * media-download-tool.ts —— 音视频下载工具（yt-dlp 包装）
 *
 * 作用：把"平台页面链接"解析成真实媒体流并下载——HLS/DASH 分片合并、
 * 多站点适配、清晰度选择全部委托 yt-dlp（外部二进制；分片合并依赖 ffmpeg）。
 * 与 file-download 的分工：URL 是媒体资源直链用 file-download；是 B站/YouTube
 * 之类的**页面**链接用本工具（页面里藏着分片流，普通 HTTP 拿不到完整文件）。
 * 关键设计点：参数数组直启进程（不经 shell，杜绝命令注入）；URL 首跳 SSRF 校验
 * （yt-dlp 内部重定向无法逐跳把关，属已知局限）；超时强杀；--print 拿最终落盘路径。
 * 大小护栏双保险：--max-filesize 只在格式体积已知时生效，HLS/DASH 分片流对它不可见
 * （实测 50MB 上限被静默拖到 147MB），故另设落盘体积看门狗：定期盘点 output/media
 * 相对启动时刻的**增量**字节，超阈强杀进程并清半成品。
 */
import { spawn } from 'node:child_process';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { isPrivateTarget } from '../support/private-ip.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { appendManifest } from '../support/manifest.js';
import { planMediaDir, sanitizeJob } from '../support/output-layout.js';
import { parseToolArgs } from '../support/tool-args.js';

export const mediaDownloadParameters = z.object({
  url: z.string().describe('音视频页面的 URL（如 B站/YouTube 视频页；直链文件请用 file-download）'),
  audio_only: z.boolean().default(false).optional()
    .describe('只要音轨（转 mp3，适合播客/音乐），需 ffmpeg，默认 false'),
  max_height: z.number().int().min(144).max(2160).optional()
    .describe('视频最大高度（如 720 控体积），缺省取最优画质'),
  max_mb: z.number().min(1).max(4096).default(512).optional()
    .describe('单文件大小上限（MB）；对 HLS 分片流由本地看门狗强制中断超阈下载，默认 512'),
  allow_playlist: z.boolean().default(false).optional()
    .describe('URL 指向合集时是否下整套，默认只下单个视频'),
  job: z.string().min(1).optional()
    .describe('批量任务名：同批媒体聚到 output/jobs/<任务>/{audio,video}/，与零散产物分开'),
});

export type MediaDownloadToolArgs = z.infer<typeof mediaDownloadParameters>;

/** 一次 yt-dlp 进程调用的规范结果。 */
export interface YtDlpRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly sizeExceeded: boolean;  // 看门狗因落盘增量超阈而强杀
}

/** 看门狗盘点参数：监控目录 + 允许新增字节。 */
export interface YtDlpGuard {
  readonly dir: string;
  readonly maxBytes: number;
}

/** 进程执行后端（测试注入 stub；默认用 spawn 数组直启，不经 shell）。 */
export type YtDlpRunner = (binary: string, args: readonly string[], timeoutMs: number, guard?: YtDlpGuard) => Promise<YtDlpRunResult>;

export interface MediaDownloadToolOptions {
  readonly binaryPath?: string;   // yt-dlp 可执行文件，默认 'yt-dlp'（走 PATH）
  readonly outputDir?: string;    // 覆盖缺省产物目录（测试用）；正式产物由 job/audio/video 规则归位
  readonly root?: string;
  readonly timeoutMs?: number;    // 单次下载总时限，默认 15 分钟
  readonly guardPollMs?: number;  // 看门狗盘点间隔，默认 2000
  readonly runner?: YtDlpRunner;
}

export class MediaDownloadTool implements Tool {
  readonly name = 'media-download';
  readonly description =
    '下载音视频平台的资源（B站/YouTube 等页面链接），yt-dlp 解析真实流并合并分片；'
    + '支持只要音轨、限清晰度、大小上限，按 audio/video 归入 output/（批量任务传 job）。直链文件用 file-download。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(mediaDownloadParameters);
  readonly timeoutMs: number;

  private readonly binary: string;
  private readonly root: string;
  private readonly fixedDir: string | undefined;
  private readonly run: YtDlpRunner;
  private readonly guardPollMs: number;

  constructor(options: MediaDownloadToolOptions = {}) {
    this.binary = options.binaryPath ?? 'yt-dlp';
    this.root = resolve(options.root ?? projectRoot());
    // 可显式覆盖（测试）；否则每次调用按 job/audio_only 现算目录，不在实例里缓存任务态。
    this.fixedDir = options.outputDir !== undefined ? resolve(options.outputDir) : undefined;
    this.timeoutMs = options.timeoutMs ?? 900_000;
    this.guardPollMs = options.guardPollMs ?? 2_000;
    this.run = options.runner ?? ((binary, args, timeoutMs, guard) =>
      spawnYtDlp(binary, args, timeoutMs, guard, this.guardPollMs));
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(mediaDownloadParameters, args);
    if (!parsed.ok) {return parsed;}
    const { url, audio_only = false, max_height, max_mb = 512, allow_playlist = false, job } = parsed.data;

    if (!URL.canParse(url)) {
      return { ok: false, error: 'Invalid arguments: url must be an absolute URL' };
    }
    const target = new URL(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return { ok: false, error: `Invalid arguments: unsupported protocol "${target.protocol}"` };
    }
    // SSRF 首跳校验。局限：yt-dlp 内部还会自行重定向，无法逐跳把关（见 architecture 技术债）。
    if (await isPrivateTarget(target.hostname)) {
      return { ok: false, error: 'Invalid arguments: requests to localhost or private networks are not allowed' };
    }

    // 产物归位：音轨进 audio/，视频进 video/；有 job 则聚到作业目录下。扩展名由 yt-dlp 定。
    const mediaDir = this.fixedDir ?? resolve(this.root, planMediaDir(audio_only ? 'audio' : 'video', job));
    const outTemplate = join(mediaDir, '%(title).120B [%(id)s].%(ext)s');
    const cliArgs = [
      '--no-warnings',
      '--restrict-filenames',
      '--print', 'after_move:filepath',
      '--max-filesize', `${Math.ceil(max_mb)}M`,
      '-o', outTemplate,
      ...(allow_playlist ? [] : ['--no-playlist']),
      ...(audio_only ? ['-x', '--audio-format', 'mp3'] : []),
      ...(max_height !== undefined ? ['-f', audio_only ? 'ba/b' : `bv*[height<=${max_height}]+ba/b`] : []),
      url,
    ];

    let run: YtDlpRunResult;
    try {
      // 目录先建好供看门狗盘点；护栏只计本次新增字节（基线在 runner 内取）。
      await mkdir(mediaDir, { recursive: true }).catch(() => {});
      run = await this.run(this.binary, cliArgs, this.timeoutMs, { dir: mediaDir, maxBytes: max_mb * 1024 * 1024 });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: reason.includes('ENOENT')
          ? `未找到 yt-dlp（${this.binary}）。需将其装进 Agent 运行环境或在装配处配置 binaryPath`
          : `Media Error: ${reason}`,
      };
    }

    if (run.timedOut) {
      return { ok: false, error: `Media Error: 下载超时（${Math.round(this.timeoutMs / 60_000)} 分钟），已终止 yt-dlp` };
    }
    if (run.sizeExceeded) {
      return { ok: false, error: `Media Error: 落盘体积超上限 ${max_mb}MB，已终止下载并清理半成品` };
    }
    if (run.exitCode !== 0) {
      return { ok: false, error: `yt-dlp 退出码 ${run.exitCode ?? 'null'}: ${tail(run.stderr, 400)}` };
    }

    // --print after_move:filepath 把最终文件路径逐行打到 stdout，取最后一条。
    const paths = run.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    const last = paths[paths.length - 1];
    const count = paths.length;
    if (last === undefined) {
      return { ok: true, data: 'yt-dlp 正常结束但未报告落盘路径（可能源无可用格式）' };
    }

    // 记账：每个成品一行写进产出清单（失败不影响下载结果）。
    const kind = audio_only ? 'audio' : 'video';
    for (const path of paths) {
      const rel = path.startsWith(this.root) ? path.slice(this.root.length + 1) : path;
      const bytes = (await stat(path).catch(() => undefined))?.size ?? 0;
      await appendManifest(this.root, {
        at: new Date().toISOString(), via: 'media-download', url, path: rel, bytes, kind,
        ...(job !== undefined ? { job: sanitizeJob(job) } : {}),
        session: context.sessionId,
      });
    }

    return {
      ok: true,
      data: count > 1
        ? `已下载 ${count} 个文件 → ${paths.map(shorten(this.root)).join('、')}`
        : `已下载 → ${shorten(this.root)(last)}`,
    };
  }
}

/** 盘点目录内全部文件字节总和；目录不存在视为 0。 */
async function dirBytes(dir: string): Promise<number> {
  try {
    const names = await readdir(dir);
    const sizes = await Promise.all(names.map(async (name) => {
      try {return (await stat(join(dir, name))).size;}
      catch {return 0;}
    }));
    return sizes.reduce((sum, n) => sum + n, 0);
  } catch {return 0;}
}

/**
 * 默认执行后端：spawn 数组直启（不经 shell，参数无注入面），超时 SIGKILL；
 * 另带体积看门狗——**先取基线再启进程**（消除「启动瞬间写满、基线晚于增量」的竞态），
 * 只计新增字节避免旧文件误杀；超阈强杀并删 *.part/*.ytdl 半成品——
 * HLS 体积对 yt-dlp 不可见，护栏必须本地兜底。
 */
export function spawnYtDlp(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  guard?: YtDlpGuard,
  pollMs = 2_000,
): Promise<YtDlpRunResult> {
  // 基线先行：无 guard 时为 0，立即进入 spawn。
  return (guard === undefined ? Promise.resolve(0) : dirBytes(guard.dir)).then(
    (baseline) => new Promise<YtDlpRunResult>((resolvePromise, rejectPromise) => {
      const child = spawn(binary, [...args]);
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let sizeExceeded = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);

      let watcher: NodeJS.Timeout | undefined;
      if (guard !== undefined) {
        watcher = setInterval(() => {
          void dirBytes(guard.dir).then((now) => {
            if (now - baseline > guard.maxBytes) {
              sizeExceeded = true;
              child.kill('SIGKILL');
            }
          });
        }, pollMs);
      }
      const stopWatcher = (): void => {
        clearTimeout(timer);
        if (watcher !== undefined) {clearInterval(watcher);}
      };

      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on('error', (error) => { stopWatcher(); rejectPromise(error); });
      child.on('close', () => {
        stopWatcher();
        void (async () => {
          if (sizeExceeded && guard !== undefined) {
            // 只清半成品（.part/.ytdl）；完整成品不属该后缀，不会误删。
            try {
              const names = await readdir(guard.dir);
              await Promise.all(names
                .filter((name) => name.endsWith('.part') || name.endsWith('.ytdl'))
                .map((name) => rm(join(guard.dir, name), { force: true })));
            } catch {/* 清理失败不阻断报错回喂 */}
          }
          resolvePromise({ exitCode: child.exitCode, stdout, stderr, timedOut, sizeExceeded });
        })();
      });
    }),
  );
}

/** 相对项目根展示路径，省 token。 */
function shorten(root: string): (path: string) => string {
  return (path: string) => (path.startsWith(root) ? path.slice(root.length + 1) : path);
}

/** 取末尾 n 字符（错误信息太长时保尾部，yt-dlp 的关键报错在末行）。 */
function tail(text: string, n: number): string {
  const trimmed = text.trim();
  return trimmed.length <= n ? trimmed : `…${trimmed.slice(-n)}`;
}
