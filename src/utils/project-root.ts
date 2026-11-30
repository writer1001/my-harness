/**
 * project-root.ts —— 项目根目录
 *
 * 工具的默认基准（shell 的 cwd、file/list-dir/search-file 的 root）。
 *
 * 由本模块位置向上两级推导：src/utils → src → 项目根（编译后 dist/utils → dist → 根）。
 * 不依赖 cwd、环境变量或入口方式（./dsh 或 pnpm dsh），从任何目录调用都稳定。
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function projectRoot(): string {
  return ROOT;
}
