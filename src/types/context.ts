/**
 * 上下文压缩配置。
 *
 * 由 profile 声明、经 loadPreset 解析、传给 main 的 runAndRecord；当 Session 历史
 * 超过 maxMessages 时触发压缩，保留最近 keepRecent 条，其余总结成摘要。
 */
export interface ContextConfig {
  readonly enabled: boolean;          // 是否启用压缩
  readonly maxMessages: number;       // 触发压缩的历史条数阈值
  readonly keepRecent: number;        // 压缩后保留的最近条数
  readonly summarizePrompt?: string;  // 生成摘要的指令；省略用内置默认
}
