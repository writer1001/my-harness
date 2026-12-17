/**
 * model.ts —— 评测形态"用哪个模型名"的取值词汇
 *
 * 只有一个目标模型名和一条选择规则，为什么要单独成文件（而不是留在 run-bench.ts）：
 * `dsh doctor` 也要回答"清单里没有配置名时会不会没事"，而它绝不能为了问这一句去 import
 * 整个评测交卷模块（那里牵着 HTTP、落盘与进程出口）。契约层与自检层共用一个判据，
 * 判据才只有一处定义——两处各写一遍就会漂移成"自检说一套、跑分做一套"。
 */

/**
 * 平台签发并在 `/models` 清单中使用的答题模型。
 *
 * 按精确名称匹配，不做模糊匹配，以免选中名称相近的其他模型。
 */
export const PREFERRED_BENCH_MODEL = 'deepseek-v4.1-flash';

/**
 * 从平台 `/models` 清单里挑答题模型：命中目标名就用它，否则退回清单首项。
 *
 * 平台参数不带模型名，这是契约中需在运行时决策的缺口；清单顺序无保证，故优先按名称匹配。
 * 返回 undefined 表示清单为空。
 */
export function preferPlatformModel(names: readonly string[]): string | undefined {
  return names.find((name) => name.toLowerCase() === PREFERRED_BENCH_MODEL) ?? names[0];
}
