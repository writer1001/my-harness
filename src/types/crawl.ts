/**
 * crawl.ts —— 爬取礼貌策略的类型契约。
 *
 * respect = 遵守 robots.txt（含 Crawl-delay）；ignore = 个人使用跳过检查。
 * 这是用户级开关（config crawl.robots），不是模型可翻转的参数。
 * 类型放契约层，config 的校验 schema 与各工具的 robotsDefault 选项由此同向引用，
 * 避免装配层（config）反向依赖实现层（tools）。
 */
export type RobotsPolicyMode = 'respect' | 'ignore';
