/**
 * bench 模块对外接口（与 src/cli、src/panel 平级的第三适配器）。
 */
export { PREFERRED_BENCH_MODEL, preferPlatformModel } from './model.js';
export { runBench, reportBenchFailure, pickAnswer, promptContent, platformHost } from './run-bench.js';
export type { BenchRequest } from './run-bench.js';
export { exportTraceLines, flattenValue, clip } from './trace-export.js';
export type { BenchTraceLine } from './trace-export.js';
export { collectOutputs, snapshotFiles } from './outputs.js';
export type { BenchOutput, FileSnapshot } from './outputs.js';
export { redact, secretValues } from './redact.js';
