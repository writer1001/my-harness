/**
 * schema.ts —— 用户配置文件的「形状声明」
 *
 * 作用：用 Zod 描述 config.json 的形状。所有全局配置字段必填——
 * 默认值只在 config.json 里，代码不再放任何默认常量。形状不符即报错。
 * 厂商标识只作 type 字段的值，不作字段名/键名。
 */
import { z } from 'zod';

const llmProviderSchema = z.object({
  type: z.string().min(1).describe('provider 实现类，如 deepseek、modelscope'),
  baseUrl: z.string().min(1).describe('接口地址'),
  model: z.string().min(1).describe('模型名'),
  apiKey: z.string().optional(), // 可选：空串/缺省统一为空串，选用时才校验
});

export const userConfigSchema = z.object({
  /** 多个 LLM provider，按数组顺序尝试；至少一项（缺了由 loader 友好报错） */
  llmProviders: z.array(llmProviderSchema).min(1).optional(),
  defaults: z.object({
    maxTurns: z.number().int().positive(),
    temperature: z.number().min(0),
    topP: z.number().min(0),
    maxTokens: z.number().int().positive(),
  }),
  search: z.object({
    provider: z.enum(['duckduckgo', 'tavily']),
    apiKeys: z.array(z.object({
      type: z.string().min(1),
      apiKey: z.string().default(''), // 只做「缺省归一为空串」，不是默认值
    })),
  }),
  profile: z.string().min(1),
  traceDir: z.string().min(1),
});

export type UserConfig = z.infer<typeof userConfigSchema>;
