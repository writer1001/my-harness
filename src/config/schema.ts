/**
 * schema.ts —— 用户配置文件的「形状声明」
 *
 * 作用：用 Zod 描述 config.json 的形状。所有全局配置字段必填——
 * 默认值只在 config.json 里，代码不再放任何默认常量。形状不符即报错。
 * 厂商标识只作 type 字段的值，不作字段名/键名。
 */
import { z } from 'zod';
import { robotsPolicySchema } from '../implementations/tools/robots.js';
import { cacheConfigSchema } from '../implementations/cache/response-cache.js';

const llmProviderSchema = z.object({
  type: z.string().min(1).describe('provider 实现类，如 deepseek、modelscope'),
  baseUrl: z.string().min(1).describe('接口地址'),
  model: z.string().min(1).describe('模型名'),
  apiKey: z.string().optional(), // 可选：空串/缺省统一为空串，选用时才校验
  supportsVision: z.boolean().optional()
    .describe('该模型能否看图（如 Qwen-VL）；缺省 false——文本模型收到图片会被降级成占位文字而非报错'),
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
    apiKey: z.string().min(1).describe('检索 API Key（Tavily；免费额度见 tavily.com）'),
  }),
  /** 爬取行为（可整块省略，省略时按 respect 处理） */
  crawl: z.object({
    robots: robotsPolicySchema.describe('robots.txt：respect=遵守（含 Crawl-delay）；ignore=个人使用跳过检查'),
    cookiesPath: z.string().min(1).optional().describe('Netscape 格式 cookies 文件路径（相对项目根），web-render 登录态自动注入'),
  }).optional(),
  /** 网络响应缓存（可整块省略，省略=开启且取下列默认值；关闭请写 enabled: false） */
  cache: cacheConfigSchema.extend({
    ttlHours: z.number().min(0.01).default(6).describe('缺省 6 小时'),
    maxEntries: z.number().int().positive().default(500).describe('缺省 500 条'),
    maxMb: z.number().positive().default(64).describe('缺省 64 MB'),
    dir: z.string().min(1).default('.cache/web').describe('缺省 .cache/web'),
  }).partial().optional(),
  profile: z.string().min(1),
  traceDir: z.string().min(1),
});

export type UserConfig = z.infer<typeof userConfigSchema>;
