/**
 * cache.ts —— `dsh cache` 子命令（stat / clear）
 *
 * cache **需要配置**：缓存目录与开关由 config cache 块定义。只删 *.json。
 */
import { ResponseCache } from '../implementations/cache/index.js';
import type { CacheConfig } from '../types/index.js';
import { formatBytes } from '../utils/format.js';
import { stdoutStyle, writeAnswer } from '../utils/logger.js';

export async function runCacheCommand(action: 'stat' | 'clear', cache: CacheConfig): Promise<void> {
  const rc = new ResponseCache(cache);
  if (action === 'stat') {
    const { entries, bytes } = await rc.stats();
    writeAnswer(`响应缓存: ${stdoutStyle.teal(`${entries} 条`)} ${stdoutStyle.slate(`· ${formatBytes(bytes)}`)}`);
    writeAnswer(`  ${stdoutStyle.slate(`目录: ${cache.dir}${cache.enabled ? '' : '（当前未启用）'}`)}`);
    return;
  }
  const removed = await rc.clear();
  writeAnswer(`已清空响应缓存：删除 ${stdoutStyle.teal(`${removed} 条`)} ${stdoutStyle.slate(`(${cache.dir})`)}`);
}
