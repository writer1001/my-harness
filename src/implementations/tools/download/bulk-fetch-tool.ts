/**
 * bulk-fetch-tool.ts —— 清单批量下载
 *
 * 作用：读项目内的清单文件（一行一个 URL，`#` 注释与空行跳过），逐条委托
 * FileDownloadTool 下载——于是去重（manifest）、类型归位（jobs/<任务>/<类型>）、
 * 大小上限、SSRF 等全部护栏自动继承，本工具只负责"读单 → 循环 → 汇总"。
 * 顺序执行（串行=天然限速）；单条失败记账不中断，末尾统一报告可补抓项。
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { JSONSchema, RobotsPolicyMode, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { FileDownloadTool } from './file-download-tool.js';
import { safeRelativeFilename, withinRoot } from '../support/path-safety.js';
import { parseToolArgs } from '../support/tool-args.js';

export const bulkFetchParameters = z.object({
  list_file: safeRelativeFilename('URL 清单文件（相对项目根），一行一个 URL，# 开头为注释行')
    .describe('如 "input/urls.txt"'),
  job: z.string().min(1).describe('批量任务名：产物聚到 output/jobs/<任务>/<类型>/ 并统一记账'),
  max_items: z.number().int().min(1).max(200).default(50).optional()
    .describe('本次最多处理条数（默认 50），超出部分下次续跑'),
  max_mb: z.number().min(1).max(2048).default(200).optional().describe('单文件大小上限（MB），默认 200'),
});

export type BulkFetchToolArgs = z.infer<typeof bulkFetchParameters>;

export interface BulkFetchToolOptions {
  readonly root?: string;
  readonly fetchImpl?: typeof fetch; // 透传给 FileDownloadTool（测试注入）
  readonly budgetMs?: number;        // 整轮时间预算（每条自带 300s 下载超时，无总预算会死等），默认 10 分钟
  readonly robotsDefault?: RobotsPolicyMode; // 透传给内部 file-download（礼貌开关归 config）
}

export class BulkFetchTool implements Tool {
  readonly name = 'bulk-fetch';
  readonly description =
    '按清单文件批量下载资源：读 input/ 下的 URL 清单（每行一个，支持 # 注释），'
    + '逐条走 file-download 的护栏（去重、类型归位、大小上限、记账），返回汇总报告。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(bulkFetchParameters);

  private readonly root: string;
  private readonly downloader: FileDownloadTool;
  private readonly budgetMs: number;

  constructor(options: BulkFetchToolOptions = {}) {
    this.root = resolve(options.root ?? projectRoot());
    this.budgetMs = options.budgetMs ?? 600_000;
    this.downloader = new FileDownloadTool({
      root: this.root,
      robotsDefault: options.robotsDefault ?? 'respect',
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    });
  }

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(bulkFetchParameters, args);
    if (!parsed.ok) {return parsed;}
    const { list_file, job, max_items = 50, max_mb = 200 } = parsed.data;

    const loc = withinRoot(this.root, list_file);
    if (!loc.ok) {return loc;}
    const listPath = loc.target;
    let raw: string;
    try {
      raw = await readFile(listPath, 'utf8');
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `清单不可读：${list_file}（${reason}）` };
    }

    const urls = raw.split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#') && /^https?:\/\//.test(line));
    if (urls.length === 0) {return { ok: false, error: '清单里没有有效 URL（每行一个 http(s) 地址，# 开头视为注释）' };}
    const batch = urls.slice(0, max_items);

    const done: string[] = [];
    const reused: string[] = [];
    const failures: Array<{ url: string; error: string }> = [];
    const deadline = Date.now() + this.budgetMs;
    let processed = 0;
    let stoppedByBudget = false;
    for (const url of batch) {
      if (Date.now() >= deadline) {stoppedByBudget = true; break;}
      processed += 1;
      const result = await this.downloader.execute({ url, job, max_mb }, context);
      if (result.ok) {
        // 直接用 file-download 的完整回报行（含体量与落点），不做前缀剪裁。
        if (result.data.includes('复用')) {reused.push(url);}
        else {done.push(result.data);}
      } else {
        failures.push({ url, error: result.error.slice(0, 160) });
      }
    }

    const remaining = urls.length - processed;
    const lines = [`批量下载（清单 ${list_file}，共 ${urls.length} 条，本次处理 ${processed} 条，任务 "${job}"）`,
      '', `✓ 新下载 ${done.length}：`, ...done.map((d) => `  ${d}`),
      reused.length > 0 ? `↻ 复用已有 ${reused.length}（同 URL 曾下过）` : '',
      failures.length > 0 ? `✗ 失败 ${failures.length}：` : '',
      ...failures.map((f) => `  ${f.url} → ${f.error}`),
      '',
      stoppedByBudget
        ? `时间预算耗尽，剩余 ${remaining} 条未处理：再次调用会自动跳过已下项续跑。`
        : remaining > 0
          ? `剩余 ${remaining} 条未处理：提高 max_items 或再次调用（已下载项会自动复用）。`
          : '全部处理完毕。'];
    return { ok: true, data: lines.filter((l) => l !== undefined).join('\n').trimEnd() };
  }
}
