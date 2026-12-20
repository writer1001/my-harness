/**
 * file-info-tool.ts —— 产物文件体检
 *
 * 解决的问题：模型只知道"文件落盘了"，不知道文件究竟是什么——多大、是不是真图、
 * 能不能播、有多长。缺这些信息它只能盲猜或反复重下。本工具只读元信息，不读内容，
 * 也不做视觉理解。
 *
 * 元信息尽量走便宜的路：图片尺寸直接从文件头读，格式各自的尺寸字段就在固定偏移上，
 * 读几 KB 就够，不必引库；音视频的时长与编码交给系统的 ffprobe，进程用参数数组直
 * 接拉起。扩展名与声明的类型会说谎，文件头不会——所以"是什么"以魔数为准。
 */
import { spawn } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { formatBytes } from '../../../utils/format.js';
import { projectRoot } from '../../../utils/project-root.js';
import { withinRoot } from '../support/path-safety.js';
import { parseToolArgs } from '../support/tool-args.js';
import { classifyKind } from '../support/output-layout.js';

export const fileInfoParameters = z.object({
  filename: z.string().min(1).describe('要查看的文件（相对项目根），如 "output/images/poster.jpg"'),
});

export type FileInfoArgs = z.infer<typeof fileInfoParameters>;

export interface FileInfoToolOptions {
  readonly root?: string;
  readonly ffprobePath?: string;   // 默认 'ffprobe'（走 PATH）
  /** ffprobe 单次调用的时限；缺省取构造函数的默认值。 */
  readonly timeoutMs?: number;
}

/** 文件头魔数 → 类型名（与 MIME 声明不符时以魔数为准，那才是文件的真实身份）。 */
const MAGIC_SIGNATURES: ReadonlyArray<[number[], string, string]> = [
  [[0x89, 0x50, 0x4e, 0x47], 'PNG', 'image/png'],
  [[0xff, 0xd8, 0xff], 'JPEG', 'image/jpeg'],
  [[0x47, 0x49, 0x46, 0x38], 'GIF', 'image/gif'],
  [[0x25, 0x50, 0x44, 0x46], 'PDF', 'application/pdf'],
  [[0x50, 0x4b, 0x03, 0x04], 'ZIP/EPUB/OOXML', 'application/zip'],
  [[0x1a, 0x45, 0xdf, 0xa3], 'Matroska/WebM', 'video/x-matroska'],
  [[0x49, 0x44, 0x33], 'MP3(ID3)', 'audio/mpeg'],
  [[0xff, 0xfb], 'MP3', 'audio/mpeg'],
  [[0x4f, 0x67, 0x67, 0x53], 'Ogg', 'audio/ogg'],
  [[0x52, 0x49, 0x46, 0x46], 'RIFF(WAV/AVI)', 'application/octet-stream'],
];

/** ffprobe 可执行文件的缺省路径：走 PATH 解析，ffprobePath 可覆盖。 */
const DEFAULT_FFPROBE = 'ffprobe';
/** 单次 ffprobe 调用的缺省超时（毫秒）：元信息探测不该占用整轮预算。 */
const DEFAULT_FFPROBE_TIMEOUT_MS = 20_000;

export class FileInfoTool implements Tool {
  readonly name = 'file-info';
  // 纯只读：同轮相邻调用可并行执行（AgentLoop 按本声明分组，结果按调用序写回）。
  readonly concurrency = 'parallel' as const;
  readonly description =
    '查看项目内文件体检报告：大小、真实类型（按文件头判定）、图片宽高、音视频时长与编码（ffprobe）。'
    + '用于下载后确认产物是否可用，不必读文件内容。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(fileInfoParameters);

  private readonly root: string;
  private readonly ffprobe: string;
  private readonly ffprobeTimeoutMs: number;

  constructor(options: FileInfoToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
    this.ffprobe = options.ffprobePath ?? DEFAULT_FFPROBE;
    this.ffprobeTimeoutMs = options.timeoutMs ?? DEFAULT_FFPROBE_TIMEOUT_MS;
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(fileInfoParameters, args);
    if (!parsed.ok) {return parsed;}
    const loc = withinRoot(this.root, parsed.data.filename);
    if (!loc.ok) {return loc;}
    const target = loc.target;

    let info;
    try {
      info = await stat(target);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `File Error: ${reason}` };
    }
    if (!info.isFile()) {
      return { ok: false, error: 'File Error: 目标是目录，列内容请用 list-dir' };
    }

    const magic = await readMagic(target);
    const kind = classifyKind(parsed.data.filename, magic?.mime);
    const lines = [
      `${parsed.data.filename}`,
      `  大小: ${formatBytes(info.size)} · 修改: ${info.mtime.toISOString()}`,
      `  类别: ${kind}`,
    ];
    if (magic !== undefined) {
      lines.push(`  真实类型: ${magic.label}${magic.mime !== 'application/octet-stream' ? `（${magic.mime}）` : ''}`);
    }

    if (kind === 'images') {
      const dims = await readImageDimensions(target, magic?.label ?? '');
      lines.push(dims !== undefined ? `  尺寸: ${dims.width}×${dims.height}` : '  尺寸: 未能解析（格式不支持或文件不完整）');
    }
    if (kind === 'audio' || kind === 'video') {
      const av = await probeAv(this.ffprobe, target, this.ffprobeTimeoutMs);
      lines.push(av === undefined ? '  媒体探测: ffprobe 不可用（需随 ffmpeg 安装）' : av);
    }
    return { ok: true, data: lines.join('\n') };
  }
}

async function readMagic(path: string): Promise<{ label: string; mime: string } | undefined> {
  let handle;
  try {
    handle = await open(path, 'r');
    const buffer = Buffer.alloc(12);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead);
    for (const [bytes, label, mime] of MAGIC_SIGNATURES) {
      if (head.length >= bytes.length && bytes.every((b, i) => head[i] === bytes[i])) {
        return { label, mime };
      }
    }
    if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') {
      return { label: 'WebP', mime: 'image/webp' };
    }
    if (head.subarray(4, 8).toString('ascii') === 'ftyp') {
      return { label: 'MP4/MOV(ftyp)', mime: 'video/mp4' };
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** 图片宽高：PNG/GIF/BMP/WebP 走固定偏移，JPEG 扫描 SOF 段。返回 undefined 表示拿不到。 */
async function readImageDimensions(path: string, magicLabel: string): Promise<{ width: number; height: number } | undefined> {
  let handle;
  try {
    handle = await open(path, 'r');
    if (magicLabel === 'PNG') {
      const b = await read(handle, 16, 8);
      return b === undefined ? undefined : { width: b.readUInt32BE(0), height: b.readUInt32BE(4) };
    }
    if (magicLabel === 'GIF') {
      const b = await read(handle, 6, 4);
      return b === undefined ? undefined : { width: b.readUInt16LE(0), height: b.readUInt16LE(2) };
    }
    if (magicLabel.startsWith('RIFF')) {
      const b = await read(handle, 0, 32);
      return b === undefined ? undefined : riffDims(b);
    }
    if (magicLabel === 'WebP') {
      const b = await read(handle, 0, 32);
      return b === undefined ? undefined : webpDims(b);
    }
    if (magicLabel === 'JPEG') {
      return await jpegDims(handle);
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function webpDims(head: Buffer): { width: number; height: number } | undefined {
  const fourcc = head.subarray(12, 16).toString('ascii');
  if (fourcc === 'VP8 ') {
    const start = 26; // VP8 关键帧：帧头尺寸在固定偏移
    return start + 4 <= head.length
      ? { width: head.readUInt16LE(start) & 0x3fff, height: head.readUInt16LE(start + 2) & 0x3fff }
      : undefined;
  }
  if (fourcc === 'VP8L' && head.length >= 25) {
    const bits = head.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (fourcc === 'VP8X' && head.length >= 30) {
    return { width: 1 + ((head[24] ?? 0) | ((head[25] ?? 0) << 8) | ((head[26] ?? 0) << 16)),
             height: 1 + ((head[27] ?? 0) | ((head[28] ?? 0) << 8) | ((head[29] ?? 0) << 16)) };
  }
  return undefined;
}

/** RIFF 家族：只当它是 WebP 时能拿尺寸（WAV/AVI 归音频/视频类，走 ffprobe）。 */
function riffDims(head: Buffer): { width: number; height: number } | undefined {
  const fourcc = head.subarray(8, 12).toString('ascii');
  if (fourcc === 'WEBP') {return webpDims(head);}
  return undefined;
}

async function jpegDims(handle: Awaited<ReturnType<typeof open>>): Promise<{ width: number; height: number } | undefined> {
  let offset = 2; // 跳过 SOI
  for (let guard = 0; guard < 64; guard += 1) {
    const marker = await read(handle, offset, 2);
    if (marker === undefined || marker.length < 2) {return undefined;}
    const code = marker[0];
    if (code !== 0xff) {offset += 1; continue;}
    const kind = marker[1] ?? 0;
    if (kind >= 0xc0 && kind <= 0xcf && kind !== 0xc4 && kind !== 0xc8 && kind !== 0xcc) {
      // SOF 段：offset 处为 FF Cx，长度占 offset+2..+4，精度 1 字节，高在 offset+5、宽在 offset+7。
      const seg = await read(handle, offset + 5, 4);
      if (seg === undefined) {return undefined;}
      return { height: seg.readUInt16BE(0), width: seg.readUInt16BE(2) };
    }
    const seg = await read(handle, offset + 2, 2);
    if (seg === undefined) {return undefined;}
    offset += 2 + seg.readUInt16BE(0);
  }
  return undefined;
}

async function read(handle: Awaited<ReturnType<typeof open>>, position: number, length: number): Promise<Buffer | undefined> {
  const buffer = Buffer.alloc(length);
  try {
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    return bytesRead >= length ? buffer : undefined;
  } catch {return undefined;}
}

/** ffprobe 取时长/流；缺失或超时返回 undefined 由调用方降级。 */
async function probeAv(ffprobe: string, path: string, timeoutMs: number): Promise<string | undefined> {
  const json = await runFfprobe(ffprobe, [
    '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', path,
  ], timeoutMs);
  if (json === undefined) {return undefined;}
  let parsed: { format?: { duration?: string; bit_rate?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }> };
  try {
    parsed = JSON.parse(json) as typeof parsed;
  } catch {return undefined;}

  const parts: string[] = [];
  const duration = Number.parseFloat(parsed.format?.duration ?? '');
  if (Number.isFinite(duration)) {parts.push(`时长 ${formatDuration(duration)}`);}
  const bitrate = Number.parseInt(parsed.format?.bit_rate ?? '', 10);
  if (Number.isFinite(bitrate)) {parts.push(`码率 ${(bitrate / 1000).toFixed(0)}kbps`);}
  for (const stream of parsed.streams ?? []) {
    if (stream.codec_type === 'audio') {parts.push(`音频 ${stream.codec_name ?? '?'}`);}
    else if (stream.codec_type === 'video') {
      parts.push(`视频 ${stream.codec_name ?? '?'}${stream.width !== undefined && stream.height !== undefined ? ` ${stream.width}×${stream.height}` : ''}`);
    }
  }
  return parts.length > 0 ? `  媒体: ${parts.join(' · ')}` : '  媒体: 无可读流（文件可能损坏）';
}

function runFfprobe(binary: string, args: readonly string[], timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(binary, [...args]);
    } catch {resolvePromise(undefined); return;}
    let stdout = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.on('error', () => { clearTimeout(timer); resolvePromise(undefined); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise(code === 0 && stdout !== '' ? stdout : undefined);
    });
  });
}

function formatDuration(sec: number): string {
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}分${String(s).padStart(2, '0')}秒` : `${s}秒`;
}
