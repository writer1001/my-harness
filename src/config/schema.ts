/**
 * schema.ts —— 用户配置文件的「形状声明」
 *
 * 作用：用 Zod 描述 config.json 的形状。所有全局配置字段必填——
 * 默认值只在 config.json 里，代码不再放任何默认常量。形状不符即报错。
 * 厂商标识只作 type 字段的值，不作字段名/键名。
 * 词汇归属：crawl.robots 与 cache 块的 schema 住在本文件（用户配置的形状是
 * config 的职责）；其运行时类型契约在 types/（RobotsPolicyMode / CacheConfig），
 * 实现层（tools/robots、cache/ResponseCache）只消费类型，装配层不再反向依赖实现。
 */
import { z } from 'zod';
import type { RobotsPolicyMode } from '../types/index.js';

/** 礼貌策略取值（与 types/crawl.ts 的 RobotsPolicyMode 同源；satisfies 保证两不脱节）。 */
const robotsPolicySchema = z.enum(['respect', 'ignore']) satisfies z.ZodType<RobotsPolicyMode>;

/** cache 块的用户侧形状（人类单位：小时/MB）；解析成运行时形状在 loader。 */
const cacheConfigSchema = z.object({
  enabled: z.boolean().describe('是否缓存 web-fetch / web-search 的结果'),
  ttlHours: z.number().min(0.01).describe('强新鲜期（小时）：期内直接命中不发网络；过期后若有 ETag 则条件再验证'),
  maxEntries: z.number().int().positive().describe('最多保留条目数，超出按最旧淘汰'),
  maxMb: z.number().positive().describe('缓存目录体积上限（MB）'),
  dir: z.string().min(1).describe('缓存目录（相对项目根）'),
});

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
    // 折叠投影：发送时保留全文的最近工具轮数；0=关闭（旧行为：工具结果永久全文驻留）。
    toolFreshTurns: z.number().int().min(0).default(1)
      .describe('缺省 1：只保最近一轮工具结果全文，更早的折叠为 stub（确定性重算，史实仍存全量）'),
  }),
  search: z.object({
    apiKey: z.string().min(1).describe('检索 API Key（Tavily；免费额度见 tavily.com）'),
  }),
  /** 爬取行为（可整块省略，省略时按 respect 处理） */
  crawl: z.object({
    robots: robotsPolicySchema.describe('robots.txt：respect=遵守（含 Crawl-delay）；ignore=个人使用跳过检查'),
    cookiesPath: z.string().min(1).optional().describe('Netscape 格式 cookies 文件路径（相对项目根），web-render 登录态自动注入'),
  }).optional(),
  /** trace 行为（可整块省略）：新会话默认名 session_N；autoTitle 控制首轮后 AI 是否自动改标题 */
  trace: z.object({
    autoTitle: z.boolean().default(true).describe('首轮结束后用小调用给会话起标题（默认开）；关闭则保留 session_N 默认名'),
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
