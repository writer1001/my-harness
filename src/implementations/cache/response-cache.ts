/**
 * response-cache.ts —— 文本响应的磁盘缓存
 *
 * 一次调研里同一个页面常被反复取回：换个措辞再问、失败重试、多轮追问，每次都发
 * 真请求，既慢又白烧额度。本模块把文本响应按命名空间加请求要素哈希成键，一条一个
 * JSON 文件存盘，有效期内命中直接返回，一个包都不发。文件形态沿用运行记录的取向，
 * 出问题时人能直接翻。
 *
 * 新鲜度两级：期内直接用；过期但存过服务器指纹时发条件请求，对岸答"没变"就用
 * 极小流量确认复用旧副本并刷新时间窗——这是增量重爬的正解；再验证本身失败也退回
 * 旧副本，旧数据胜过没数据。
 *
 * 两条边界定调。什么能进：只有 GET、成功、文本类的响应；二进制走下载落盘，那本身
 * 就是持久化。失败去哪：这里的任何异常都降级为未命中，绝不打断主流程——缓存是
 * 加速器，不许变成故障源。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { CacheConfig } from '../../types/index.js';
import { diag } from '../../utils/logger.js';

interface CacheRecord {
  readonly key: string;
  readonly label: string;      // 人类可读的键来源（URL 或查询词），仅供排查
  readonly storedAt: number;   // Unix 毫秒
  readonly expiresAt: number;
  readonly body: string;
  readonly etag?: string;      // 服务器指纹（响应头 ETag）
  readonly lastModified?: string; // 备用指纹 Last-Modified
}

/** 查询结果：body + 新鲜度 + 可再验证信息。 */
export interface CacheEntry {
  readonly body: string;
  readonly fresh: boolean;
  readonly etag?: string;
  readonly lastModified?: string;
}

interface FileRow {
  readonly name: string;
  readonly mtime: number;
  readonly size: number;
}

/** 可缓存的内容类型：文本类；二进制（image/audio/video/zip/octet-stream）不缓存。 */
export function isCacheableContentType(contentType: string): boolean {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mime === '') {return false;}
  if (mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/')) {return false;}
  if (mime === 'application/octet-stream') {return false;}
  return mime.startsWith('text/') || mime.includes('json') || mime.includes('xml')
    || mime.includes('html') || mime.includes('javascript') || mime.includes('csv');
}

/**
 * 缓存键的形状：32 位小写十六进制（sha256 切片的结果）。
 * 全仓唯一判定点——路由层拿它定 400 语义，本模块拿它在 pathFor 单点闸住
 * 一切"键→文件路径"的拼接；两处共用一个谓词，形状定义不会漂移。
 */
export function isCacheKey(key: string): boolean {return /^[0-9a-f]{32}$/.test(key);}

export class ResponseCache {
  private readonly config: CacheConfig;
  /** 最近一轮后台清理：不阻塞抓取，但可被 settle() 等待（测试要确定性，不赌时序）。 */
  private gc: Promise<void> = Promise.resolve();

  constructor(config: CacheConfig) {
    this.config = config;
  }

  /** 装配层入口：配置未开启即返回 undefined，消费方据此跳过整条缓存路径。 */
  static fromConfig(config: CacheConfig): ResponseCache | undefined {
    return config.enabled ? new ResponseCache(config) : undefined;
  }

  /** 键 = 命名空间与要素的稳定序列化哈希；换查询词即换键，不会串数据。 */
  static key(namespace: string, parts: readonly string[]): string {
    return createHash('sha256').update([namespace, ...parts].join('\u0000')).digest('hex').slice(0, 32);
  }

  /**
   * 键 → 文件路径的唯一出口：形状不合的键根本变不成路径（含 `..`、斜杠、空字节等
   * 一切越目录形态）。调用方拿到 undefined 就当"无此条目"处理，不抛错——本模块
   * 的失败姿势一律是降级。
   */
  private pathFor(key: string): string | undefined {
    if (!isCacheKey(key)) {return undefined;}
    return join(resolve(this.config.dir), `${key}.json`);
  }

  private async readRecord(key: string): Promise<CacheRecord | undefined> {
    const path = this.pathFor(key);
    if (path === undefined) {return undefined;}
    try {
      const raw = await readFile(path, 'utf8');
      const record = JSON.parse(raw) as CacheRecord;
      return typeof record.body === 'string' ? record : undefined;
    } catch {return undefined;} // 不存在 / 坏文件：视为无
  }

  /** 强新鲜期内直接可取的正文（search 等无需再验证的场景用）。 */
  async get(key: string): Promise<string | undefined> {
    const record = await this.readRecord(key);
    if (record === undefined || Date.now() >= record.expiresAt) {return undefined;}
    return record.body;
  }

  /** 完整查询：条目存在即返回（哪怕过期），由调用方按 fresh/etag 决定直接用还是条件再验证。 */
  async entry(key: string): Promise<CacheEntry | undefined> {
    const record = await this.readRecord(key);
    if (record === undefined) {return undefined;}
    return {
      body: record.body,
      fresh: Date.now() < record.expiresAt,
      ...(record.etag !== undefined ? { etag: record.etag } : {}),
      ...(record.lastModified !== undefined ? { lastModified: record.lastModified } : {}),
    };
  }

  async set(key: string, label: string, body: string, meta: { etag?: string; lastModified?: string } = {}): Promise<void> {
    if (this.config.readOnly) {return;}
    const path = this.pathFor(key);
    if (path === undefined) {
      // 键必由 ResponseCache.key 产出；走到这里就是调用方编程错误，报一声并丢弃，不写盘。
      diag('cache', `畸形键被丢弃（编程错误）：${key.slice(0, 16)}…`);
      return;
    }
    try {
      const dir = resolve(this.config.dir);
      await mkdir(dir, { recursive: true });
      const now = Date.now();
      const record: CacheRecord = {
        key, label, storedAt: now, expiresAt: now + this.config.ttlMs, body,
        ...(meta.etag !== undefined ? { etag: meta.etag } : {}),
        ...(meta.lastModified !== undefined ? { lastModified: meta.lastModified } : {}),
      };
      await writeFile(path, `${JSON.stringify(record)}\n`, 'utf8');
      // 清理异步触发且不 await：不阻塞抓取热路径；引用存下来供 settle() 等待。
      this.gc = this.collectGarbage();
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      diag('cache', `写入失败（忽略）：${reason}`);
    }
  }

  /** 304 确认未变后刷新时间窗（body 与指纹原样保留）。 */
  async touch(key: string): Promise<void> {
    if (this.config.readOnly) {return;}
    const record = await this.readRecord(key);
    const path = record === undefined ? undefined : this.pathFor(key);
    if (record === undefined || path === undefined) {return;}
    const now = Date.now();
    await writeFile(path,
      `${JSON.stringify({ ...record, storedAt: now, expiresAt: now + this.config.ttlMs })}\n`, 'utf8').catch(() => {});
  }

  /** 等待后台清理结束（测试需要确定性状态时用，主流程不需要）。 */
  async settle(): Promise<void> {
    await this.gc;
    this.gc = this.collectGarbage();
    await this.gc;
  }

  /** 当前条目数（测试与诊断用）。 */
  async size(): Promise<number> {
    try {return (await readdir(resolve(this.config.dir))).filter((n) => n.endsWith('.json')).length;}
    catch {return 0;}
  }

  /** 面板视图：条目元数据列表（storedAt 降序；坏文件跳过）。非键形状的 *.json 是用户杂物，不算条目。 */
  async list(): Promise<Array<{ key: string; label: string; storedAt: number; expiresAt: number; bytes: number; fresh: boolean }>> {
    try {
      const dir = resolve(this.config.dir);
      const names = (await readdir(dir)).filter((n) => n.endsWith('.json'));
      const rows = await Promise.all(names.map(async (name) => {
        const key = name.slice(0, -('.json'.length));
        if (!isCacheKey(key)) {return undefined;}
        const record = await this.readRecord(key);
        if (record === undefined) {return undefined;}
        return {
          key, label: record.label, storedAt: record.storedAt, expiresAt: record.expiresAt,
          bytes: Buffer.byteLength(record.body, 'utf8'), fresh: Date.now() < record.expiresAt,
        };
      }));
      return rows
        .filter((row): row is NonNullable<typeof row> => row !== undefined)
        .sort((a, b) => b.storedAt - a.storedAt);
    } catch {return [];}
  }

  /** 原始正文（无视 TTL）——面板"看内容"的语义，不是模型取回路径（那条走 entry/304）。 */
  async raw(key: string): Promise<{ body: string; label: string; storedAt: number; expiresAt: number } | undefined> {
    const record = await this.readRecord(key);
    if (record === undefined) {return undefined;}
    return { body: record.body, label: record.label, storedAt: record.storedAt, expiresAt: record.expiresAt };
  }

  /** 单删一个条目（面板行级删除）；pathFor 已拒畸形键，这里只回是否删了东西。 */
  async remove(key: string): Promise<boolean> {
    const path = this.pathFor(key);
    if (path === undefined) {return false;}
    try {
      await rm(path, { force: true });
      return true;
    } catch {return false;}
  }

  /** 条目数与总体积（`dsh cache stat` 用）；目录不存在记 0。 */
  async stats(): Promise<{ entries: number; bytes: number }> {
    let entries = 0;
    let bytes = 0;
    try {
      const dir = resolve(this.config.dir);
      const files = (await readdir(dir)).filter((n) => n.endsWith('.json'));
      for (const name of files) {
        try {
          bytes += (await stat(join(dir, name))).size;
          entries += 1;
        } catch {/* 边读边被清的条目跳过 */}
      }
    } catch {/* 目录不存在 = 空缓存 */}
    return { entries, bytes };
  }

  /** 清空缓存目录下全部缓存条目（只删 *.json，不碰目录里其他文件）；返回删除数。 */
  async clear(): Promise<number> {
    let removed = 0;
    try {
      const dir = resolve(this.config.dir);
      const files = (await readdir(dir)).filter((n) => n.endsWith('.json'));
      for (const name of files) {
        await rm(join(dir, name), { force: true }).catch(() => {});
        removed += 1;
      }
    } catch {/* 目录不存在 = 无可清 */}
    return removed;
  }

  /**
   * 淘汰：条目数或总体积超上限就按最旧删。目录规模受 maxEntries 约束（默认 500），
   * 全量 stat 只有几毫秒，故每次写入后都查，两个上限都能及时生效——
   * 包括"单条就超体积"：它会被自己那轮清理删掉（上限是硬约束）。
   * 排序用 (mtime, 名) 双键，避免同毫秒写入时淘汰方向不确定。失败静默。
   */
  private async collectGarbage(): Promise<void> {
    try {
      const dir = resolve(this.config.dir);
      let files: string[];
      try {
        files = (await readdir(dir)).filter((name) => name.endsWith('.json'));
      } catch {return;}
      if (files.length === 0) {return;}
      if (files.length <= this.config.maxEntries && !await this.overBytes(dir, files)) {return;}

      const statRows = await Promise.all(files.map(async (name): Promise<FileRow | undefined> => {
        try {
          const info = await stat(join(dir, name));
          return { name, mtime: info.mtimeMs, size: info.size };
        } catch {return undefined;}
      }));
      const rows = statRows
        .filter((row): row is FileRow => row !== undefined)
        .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));

      let count = rows.length;
      let bytes = rows.reduce((sum, row) => sum + row.size, 0);
      for (const row of rows) {
        if (count <= this.config.maxEntries && bytes <= this.config.maxBytes) {break;}
        await rm(join(dir, row.name), { force: true }).catch(() => {});
        count -= 1;
        bytes -= row.size;
      }
    } catch {/* 清理失败无所谓 */}
  }

  /** 体积是否超限：边累加边比较，超限提前返回。 */
  private async overBytes(dir: string, files: readonly string[]): Promise<boolean> {
    let bytes = 0;
    for (const name of files) {
      try {
        bytes += (await stat(join(dir, name))).size;
        if (bytes > this.config.maxBytes) {return true;}
      } catch {/* 读不到就跳过 */}
    }
    return false;
  }
}
