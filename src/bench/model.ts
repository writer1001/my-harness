/**
 * model.ts —— 评测形态"用哪个模型名"的取值词汇
 *
 * 只有一个目标模型名和一条选择规则，为什么要单独成文件（而不是留在 run-bench.ts）：
 * `dsh doctor` 也要回答"清单里没有配置名时会不会没事"，而它绝不能为了问这一句去 import
 * 整个评测交卷模块（那里牵着 HTTP、落盘与进程出口）。契约层与自检层共用一个判据，
 * 判据才只有一处定义——两处各写一遍就会漂移成"自检说一套、跑分做一套"。
 */

/**
 * 平台统一签发、且实测出现在其 `/models` 清单里的答题模型。
 *
 * 只认这个**精确**名字：不做 `4.1`/`flash` 之类的模糊匹配——上一版模糊匹配会把
 * `deepseek-v4-flash`（不同模型）也一并选中，而清单顺序本身没有语义。
 */
export const PREFERRED_BENCH_MODEL = 'deepseek-v4.1-flash';

/**
 * 从平台 `/models` 清单里挑答题模型：命中目标名就用它，否则退回清单首项。
 *
 * 平台参数不带模型名，这是契约里唯一必须现场决策的缺口；而"首项"没有保证（实测首项是
 * deepseek-flash 时它会选错），所以显式点名优先。返回 undefined 表示清单为空。
 */
export function preferPlatformModel(names: readonly string[]): string | undefined {
  return names.find((name) => name.toLowerCase() === PREFERRED_BENCH_MODEL) ?? names[0];
}
