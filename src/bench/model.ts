/**
 * model.ts —— 评测形态"用哪个模型名"的取值词汇
 *
 * 只有一个目标模型名和一条选择规则，为什么要单独成文件（而不是留在 run-bench.ts）：
 * `dsh doctor` 也要回答"清单里没有配置名时会不会没事"，而它绝不能为了问这一句去 import
 * 整个评测交卷模块（那里牵着 HTTP、落盘与进程出口）。契约层与自检层共用一个判据，
 * 判据才只有一处定义——两处各写一遍就会漂移成"自检说一套、跑分做一套"。
 */

/**
 * 平台答题模型名的识别前缀：清单里以它开头的条目视为目标 Flash 系列。
 * 平台会随版本切换具体模型（如 deepseek-flash-1214），按前缀匹配而不是写死一个名字，
 * 免得上线日志里永远出现"清单未列目标 Flash"，也不在旧名消失后静默回退到无关模型。
 */
export const PREFERRED_BENCH_MODEL = 'deepseek-flash';

/** 命中目标 Flash 系列的判断：名称以目标前缀开头（不区分大小写）。 */
export function isBenchFlashModel(name: string): boolean {
  return name.toLowerCase().startsWith(PREFERRED_BENCH_MODEL);
}

/**
 * 从平台 `/models` 清单里挑答题模型：命中目标 Flash 系列就用它，否则退回清单首项。
 *
 * 平台参数不带模型名，这是契约中需在运行时决策的缺口；清单顺序无保证，故优先按名称匹配。
 * 返回 undefined 表示清单为空。
 */
export function preferPlatformModel(names: readonly string[]): string | undefined {
  return names.find((name) => isBenchFlashModel(name)) ?? names[0];
}
