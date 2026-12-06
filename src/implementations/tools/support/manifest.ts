/**
 * manifest.ts —— 产出清单（output/manifest.jsonl）
 *
 * 解决的问题：下载/生成类工具跑完后，"下过什么、落到哪、多大、来自哪个 URL"
 * 只存在于对话里，换个会话就查不到。清单是一份只追加的账本：每个成功产物一行，
 * 于是可以回答"这个 URL 是否已下过"（去重）与"这批产物都有啥"（盘点）。
 * 写失败绝不打断下载本身——账本是辅助，不是主流程（同 trace 的容错取向）。
 */
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { OutputKind } from './output-layout.js';
import { diag } from '../../../utils/logger.js';

export interface ManifestEntry {
  readonly at: string;               // ISO 时间
  readonly via: string;              // 产生它的工具名（file-download / media-download / web-render）
  readonly url: string;
  readonly path: string;             // 相对项目根
  readonly bytes: number;
  readonly kind: OutputKind;
  readonly job?: string;
  readonly contentType?: string;
  /** 产生它的会话 ID（取自 ToolContext）——产物可回跳对话；旧行无此字段。 */
  readonly session?: string;
}

export const MANIFEST_REL_PATH = 'output/manifest.jsonl';

/** 追加一行；异常只降级为诊断。 */
export async function appendManifest(root: string, entry: ManifestEntry): Promise<void> {
  try {
    const path = resolve(root, MANIFEST_REL_PATH);
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    diag('output', `写产出清单失败：${reason}`);
  }
}

/** 读全量清单；文件缺失/坏行返回可解析的部分（清单是缓存性质，坏了不炸）。 */
export async function readManifest(root: string): Promise<readonly ManifestEntry[]> {
  let raw: string;
  try {
    raw = await readFile(resolve(root, MANIFEST_REL_PATH), 'utf8');
  } catch {return [];}
  const entries: ManifestEntry[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') {continue;}
    try {
      const parsed = JSON.parse(line) as ManifestEntry;
      if (typeof parsed.url === 'string' && typeof parsed.path === 'string') {entries.push(parsed);}
    } catch {/* 半行跳过 */}
  }
  return entries;
}

/** 该 URL 是否已成功落过盘（清单里最新一条 + 文件仍存在）。 */
export async function findExistingDownload(
  root: string, url: string,
): Promise<{ entry: ManifestEntry; path: string } | undefined> {
  const entries = await readManifest(root);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry === undefined || entry.url !== url) {continue;}
    try {
      const info = await stat(resolve(root, entry.path));
      if (info.isFile()) {return { entry, path: entry.path };}
    } catch {/* 文件已被删，继续往前找 */}
  }
  return undefined;
}
