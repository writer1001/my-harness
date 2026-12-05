/**
 * schema.ts —— profile 文档的「形状声明」
 *
 * 作用：定义 profiles/<name>.json 允许有哪些字段。
 * systemPrompt / tools 为必填；其余为覆盖 config.defaults 或声明上下文压缩。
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
  /** 上下文压缩配置；缺省不压缩 */
  context: z.object({
    enabled: z.boolean().optional(),
    maxMessages: z.number().int().positive(),
    keepRecent: z.number().int().nonnegative(),
    summarizePrompt: z.string().min(1).optional(),
  }).optional(),
});

export type PresetConfig = z.infer<typeof presetConfigSchema>;
