/**
 * crawl.ts —— 爬取礼貌策略的类型契约。
 *
 * respect 遵守 robots.txt，含站点要求的爬取间隔；ignore 个人使用跳过检查。
 * 这是用户级开关，由配置文件的爬取块设定，不是模型可翻转的参数。类型住在契约层，
 * 配置的校验与各工具的装配选项由此同向引用，装配层不必反向依赖实现层。
 */
export type RobotsPolicyMode = 'respect' | 'ignore';
