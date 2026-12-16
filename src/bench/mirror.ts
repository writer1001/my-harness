/**
 * mirror.ts —— 本地留痕：把本题材料镜像到仓库根的持久目录
 *
 * 为什么不能只靠外层包装脚本：平台的跑分命令是 `harness-bench run -- <程序>`，Runner 直接
 * 启动 dsh 并**把临时目录删掉**。任何进程外的留痕都要求改动那条命令（平台文档没给这个口子）。
 * 于是复盘材料只能由进程自己在退出前抄一份。
 *
 * 三条纪律：
 * - 只在全部文件写成功后追加索引行：半途失败的目录不进索引，索引即"可复盘的题"清单。
 * - mkdtemp 保证并发/多题不撞名（Runner 可能连续快速启动）。
 * - 交付物按体积上限复制：答错的题往往要看当时那个文件，但一份视频不该塞满磁盘。
 */
import { appendFile, copyFile, mkdir, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import type { TokenUsage } from '../types/index.js';
import type { BenchEgress, BenchEgressSource } from './proxy.js';
import { TRACE_FILE_NAME } from './contract.js';

export interface RunSummary {
  readonly startedAt: string;
  readonly durationMs: number;
  readonly egress?: BenchEgress;
  /** 出口来源：env = Runner 注入（不可绕开），config = 本机自配（可降级直连）。 */
  readonly egressSource?: BenchEgressSource;
  readonly proxyPreflightMs?: number;
  /** 题面给的附件签名链接数（交卷文本里已换成附件编号，镜像里留原文）。 */
  readonly attachments?: number;
  readonly host: string;
  readonly model: string;
  readonly vision: boolean;
  readonly prompt: string;
  readonly finishReason: string;
  readonly turns: number;
  /**
   * 答案是在收束窗内交回的：轮次到顶，或剩余工作窗已跌进 toolResultReserveMs。
   * 此时 finishReason 仍是 'stop'——不记这一笔，"检索没做完被迫收口"与"自然答完"在留痕里同形。
   */
  readonly finalized?: boolean;
  readonly toolCalls: number;
  readonly outputCount: number;
  readonly omittedOutputs: number;
  readonly retriedWithoutImages: boolean;
  readonly artifactsCopied?: number;
  readonly artifactsSkipped?: number;
  readonly usage?: TokenUsage;
  readonly error?: string;
}

export interface MirrorOptions {
  readonly root: string;                 // 项目根
  readonly dir: string;                  // 持久目录名（单级，来自配置）
  readonly workdir: string;              // 本题工作目录（交付物的所在）
  readonly trace: string;                // 提交轨迹原文
  readonly block: string;                // 结果块原文
  readonly artifacts: readonly string[]; // 相对 workdir 的交付文件
  readonly summary: RunSummary;
}

/** 单个交付物与总量上限：留痕是刚需，磁盘不是无限的（视频/音频类宁可标跳过）。 */
const ARTIFACT_MAX_BYTES = 4 * 1024 * 1024;
const MIRROR_MAX_BYTES = 24 * 1024 * 1024;
const DIR_NAME = /^[\w-][\w.-]{0,63}$/;

/** 镜像一题。抛错即"未留痕"，由调用方降级为诊断（交卷优先）。 */
export async function mirrorRun(options: MirrorOptions): Promise<{ readonly id: string; readonly copied: number; readonly skipped: number }> {
  if (!DIR_NAME.test(options.dir)) {throw new Error(`bench.persistDir 需是单级目录名，得到 "${options.dir}"`);}
  const base = join(options.root, options.dir);
  await mkdir(base, { recursive: true, mode: 0o700 });
  // 配置写错成 "../etc" 之类要在落盘前被拦下：resolveDir 那类越界判定同样适用于这里。
  const rel = relative(await realpath(options.root), await realpath(base));
  if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith('..') || options.dir.includes('/') || options.dir.includes('\\')) {
    throw new Error(`镜像目录越出项目根：${options.dir}`);
  }
  const stamp = options.summary.startedAt.replace(/[:.]/g, '-');
  const dir = await mkdtemp(join(base, `${stamp}-`));

  await writeFile(join(dir, TRACE_FILE_NAME), options.trace, { flag: 'wx', mode: 0o600 });
  await writeFile(join(dir, 'hb-result.txt'), options.block, { flag: 'wx', mode: 0o600 });
  await writeFile(join(dir, 'prompt.txt'), `${options.summary.prompt}\n`, { flag: 'wx', mode: 0o600 });

  const { copied, skipped } = await copyArtifacts(options.workdir, dir, options.artifacts);
  const summary: RunSummary = { ...options.summary, artifactsCopied: copied, artifactsSkipped: skipped };
  const row = `${JSON.stringify({ id: basename(dir), ...summary })}\n`;
  await writeFile(join(dir, 'summary.jsonl'), row, { flag: 'wx', mode: 0o600 });
  await appendFile(join(base, 'index.jsonl'), row, { mode: 0o600 }); // 全部就绪才进索引
  return { id: basename(dir), copied, skipped };
}

/** 逐个复制交付物，越限的只记名字不搬内容。 */
async function copyArtifacts(workdir: string, dir: string, artifacts: readonly string[]): Promise<{ copied: number; skipped: number }> {
  let copied = 0;
  let skipped = 0;
  let total = 0;
  for (const rel of artifacts) {
    const info = await stat(join(workdir, rel)).catch(() => undefined);
    if (info === undefined || !info.isFile() || info.size > ARTIFACT_MAX_BYTES || total + info.size > MIRROR_MAX_BYTES) {
      skipped += 1; continue; // 读不到、不是普通文件、或越过体积上限：只记名字不搬内容
    }
    const target = join(dir, 'artifacts', rel);
    try {
      await mkdir(join(target, '..'), { recursive: true });
      await copyFile(join(workdir, rel), target);
      total += info.size;
      copied += 1;
    } catch {skipped += 1;}
  }
  return { copied, skipped };
}
