/**
 * media-download-tool.ts —— 从媒体平台页面下载音视频
 *
 * 平台页面里藏着的是一条分片流，普通 HTTP 取不到完整文件。解析页面、合并分片、适配
 * 各家站点、选清晰度，这些全部委托外部下载器，本工具只做包装。与直链下载的分工看
 * 链接形态：已经是资源直链就用直链工具，是站点播放页才用这里。
 *
 * 安全与稳健有三处讲究。启动外部进程时用参数数组而非拼命令行，注入便无从下手。目标
 * 地址只校验第一跳——外部下载器内部还会怎么跳转不是我们能逐跳把关的，这条局限记在
 * 架构文档技术债里。整体有超时强杀，不会挂死。
 *
 * 体积上限是双保险，因为单一手段不可靠：下载器自带的按大小选格式只在体积已知时生效，
 * 分片流对它不可见，真实下载中曾越过上限（见 docs/measurements.md）。所以另设落盘看门狗，
 * 定期盘点输出目录相对启动时刻的增量字节，超阈就强杀进程并清掉半成品。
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
  readonly aborted?: boolean;      // 运行级取消：外部进程被终止，半成品同规则清理
}

/** 看门狗盘点参数：监控目录 + 允许新增字节。 */
export interface YtDlpGuard {
  readonly dir: string;
  readonly maxBytes: number;
}

/** 进程执行后端（测试注入 stub；默认用 spawn数组(用数组保存多个子进程)直启，不经 shell）。 */
export type YtDlpRunner = (binary: string, args: readonly string[], timeoutMs: number, guard?: YtDlpGuard, signal?: AbortSignal) => Promise<YtDlpRunResult>;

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
  readonly timeoutMs: number;     // Tool 契约：execute 挂钟截止（进程强杀 + 收尾余量）
  readonly runTimeoutMs: number;  // 外部进程自身的强杀线（装配项 timeoutMs）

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
    // 两层截止分工：runTimeoutMs 杀外部进程（自报 timedOut 带文案），Tool.timeoutMs 再加
    // 余量——让内部强杀先到期，编排层 race 只兜"进程杀不动"的极端情况。
    this.runTimeoutMs = options.timeoutMs ?? 900_000;
    this.timeoutMs = this.runTimeoutMs + 120_000;
    this.guardPollMs = options.guardPollMs ?? 2_000;
    this.run = options.runner ?? ((binary, args, timeoutMs, guard, signal) =>
      spawnYtDlp(binary, args, timeoutMs, guard, this.guardPollMs, signal));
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
      run = await this.run(this.binary, cliArgs, this.runTimeoutMs, { dir: mediaDir, maxBytes: max_mb * 1024 * 1024 }, context.signal);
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
      return { ok: false, error: `Media Error: 下载超时（${Math.round(this.runTimeoutMs / 60_000)} 分钟），已终止 yt-dlp` };
    }
    if (run.aborted === true) {
      return { ok: false, error: 'Media Error: 已取消（外部下载进程被终止，半成品已清理）' };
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
      const rel = shorten(this.root)(path);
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
 * 默认执行后端：用参数数组直接启动外部进程，不经 shell，注入没有落点；超时强杀。
 * 体积看门狗先记录输出目录基线、再启动进程——顺序反过来会把进程抢先写入的字节算进基线，
 * 增量就失真了；只计新增也避免误杀目录里的旧文件。超阈强杀并清掉下载残留的半成品；
 * 取消信号同样强杀并走这套清理——外部进程是硬取消档，不等它自觉退出。
 */
export function spawnYtDlp(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  guard?: YtDlpGuard,
  pollMs = 2_000,
  signal?: AbortSignal,
): Promise<YtDlpRunResult> {
  // 基线先行：无 guard 时为 0，立即进入 spawn。
  return (guard === undefined ? Promise.resolve(0) : dirBytes(guard.dir)).then(
    (baseline) => new Promise<YtDlpRunResult>((resolvePromise, rejectPromise) => {
      const child = spawn(binary, [...args]);
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let sizeExceeded = false;
      let aborted = false;

      const onAbort = (): void => { aborted = true; child.kill('SIGKILL'); };
      if (signal !== undefined) {
        if (signal.aborted) {onAbort();} else {signal.addEventListener('abort', onAbort, { once: true });}
      }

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
        if (signal !== undefined) {signal.removeEventListener('abort', onAbort);}
      };

      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on('error', (error) => { stopWatcher(); rejectPromise(error); });
      child.on('close', () => {
        stopWatcher();
        void (async () => {
          if ((sizeExceeded || aborted) && guard !== undefined) {
            // 只清半成品（.part/.ytdl）；完整成品不属该后缀，不会误删。
            try {
              const names = await readdir(guard.dir);
              await Promise.all(names
                .filter((name) => name.endsWith('.part') || name.endsWith('.ytdl'))
                .map((name) => rm(join(guard.dir, name), { force: true })));
            } catch {/* 清理失败不阻断报错回喂 */}
          }
          resolvePromise({ exitCode: child.exitCode, stdout, stderr, timedOut, sizeExceeded, ...(aborted ? { aborted } : {}) });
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
