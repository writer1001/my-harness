/**
 * 上下文压缩配置。
 *
 * 由角色文件声明、装载时解析、循环开始前消费：历史条数超过上限时触发压缩，
 * 保留最近若干条，其余总结成一段摘要。
 */
export interface ContextConfig {
  readonly enabled: boolean;          // 是否启用压缩
  readonly maxMessages: number;       // 触发压缩的历史条数阈值
  readonly keepRecent: number;        // 压缩后保留的最近条数
  readonly summarizePrompt?: string;  // 生成摘要的指令；省略用内置默认
}
