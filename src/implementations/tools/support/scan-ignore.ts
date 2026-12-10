/**
 * scan-ignore.ts —— 递归扫描共用的目录忽略表与文件准入判定
 *
 * search-file 与 search-content 都要"跳过依赖与构建产物"，两处各写一份必然分叉（一个跳过
 * .cache 另一个不跳，就会出现在目录里能找到、按内容搜不到的怪现象）。共用一份名单。
 *
 * 二进制判定走扩展名而不是读若干字节猜类型：猜需要在每个文件上先做一次 IO，而本项目要扫的
 * 目录里，二进制文件的扩展名基本就是那几类，误判的代价只是少搜一个文件。
 */

/** 依赖、构建产物、缓存与运行数据目录：整目录跳过。 */
export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.cache', 'out',
  'traces', 'output', '.pnpm-store',
]);

/** 明确不是文本的扩展名（大小写无关）。 */
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.heic', '.tiff',
  '.mp3', '.wav', '.flac', '.m4a', '.ogg', '.opus', '.aac', '.mp4', '.webm', '.mkv', '.mov', '.avi',
  '.zip', '.gz', '.bz2', '.xz', '.7z', '.rar', '.tar',
  '.pdf', '.docx', '.doc', '.xlsx', '.xls', '.pptx',
  '.node', '.wasm', '.so', '.dll', '.exe', '.bin', '.dat', '.lockb',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
]);

export function isLikelyBinary(filename: string): boolean {
  const dot = filename.lastIndexOf('.');
  if (dot < 0) {return false;}
  return BINARY_EXT.has(filename.slice(dot).toLowerCase());
}

/**
 * 这个目录名该跳过吗。以 . 开头的隐藏目录一并跳过（.git 之外还有 .venv/.idea 等），
 * 但 .github 这类**内容目录**除外——里面的工作流配置常是搜索目标。
 */
export function shouldSkipDir(name: string): boolean {
  if (IGNORED_DIRS.has(name)) {return true;}
  return name.startsWith('.') && name !== '.github';
}
