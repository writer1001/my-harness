/**
 * schema.ts —— 角色文件的形状
 *
 * 系统提示与工具名单必填；其余是可选的模型参数覆盖与窗口压缩声明。校验发生在
 * 文件内容进入运行时之前，形状不符当场报错，不让半套角色流进装配。
 */
import { z } from 'zod';

export const presetConfigSchema = z.object({
  systemPrompt: z.string().min(1).describe('填充 system message 的指令'),
  tools: z.array(z.string().min(1)).describe('本 profile 暴露给 Agent 的工具名'),
  maxTurns: z.number().int().positive().optional(),
  temperature: z.number().min(0).optional(),
  topP: z.number().min(0).optional(),
  maxTokens: z.number().int().positive().optional(),
  toolFreshTurns: z.number().int().min(0).optional().describe('覆盖 config.defaults.toolFreshTurns（折叠投影轮数）'),
  /** 发送视图的角色级限幅；运行回执与轨迹不改。 */
  toolProjection: z.object({
    costlyMultiplier: z.number().int().min(1).max(2).optional(),
    previewChars: z.record(z.string(), z.number().int().min(256).max(200_000)).optional(),
  }).optional(),
  /** 上下文压缩配置；缺省不压缩 */
  context: z.object({
    enabled: z.boolean().optional(),
    maxMessages: z.number().int().positive(),
    maxChars: z.number().int().positive().optional()
      .describe('字符数阈值：与 maxMessages 构成"任一超限即压缩"，覆盖 fold 折叠不到的超长 assistant/user 正文'),
    keepRecent: z.number().int().nonnegative(),
    summarizePrompt: z.string().min(1).optional(),
  }).optional(),
});

export type PresetConfig = z.infer<typeof presetConfigSchema>;
