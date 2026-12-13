/**
 * 上下文压缩配置。
 *
 * 由角色文件声明、装载时解析、循环开始前消费：历史条数超过上限时触发压缩，
 * 保留最近若干条，其余总结成一段摘要。
 */
export interface ContextConfig {
  readonly enabled: boolean;          // 是否启用压缩
  readonly maxMessages: number;       // 触发压缩的历史条数阈值
  /**
   * 触发压缩的历史字符数阈值（可选）。消息条数少但正文巨大的会话（长 assistant 回答、
   * 大量 user 消息——fold 只折 tool_result，管不到这些）也能触发压缩。
   * 条数或字符数任一超限即压缩；省略则只看条数（旧行为）。
   */
  readonly maxChars?: number;
  readonly keepRecent: number;        // 压缩后保留的最近条数
  readonly summarizePrompt?: string;  // 生成摘要的指令；省略用内置默认
}
