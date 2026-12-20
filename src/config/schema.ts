/**
 * schema.ts —— 用户配置文件的形状
 *
 * 用 Zod 描述 config.json。全局字段一律必填；crawl/cache/memory/agentsMd/trace/bench 六块
 * 由 loader 在解析前归一成必在的空对象，字段默认值只在本文件用 .default() 声明一处——
 * 同一个参数出现两处真相，迟早漂移成两处不一致。厂商名只作 type 字段
 * 的取值，不作字段名，新增厂商不引入新形状。
 *
 * 站点策略与缓存块的校验形状也住在这里；它们的运行时类型在契约层，配置与工具
 * 各自向下引用同一套词汇，彼此不互引。
 */
import { z } from 'zod';
import type { RobotsPolicyMode } from '../types/index.js';

/** 礼貌策略取值（与 types/crawl.ts 的 RobotsPolicyMode 同源；satisfies 保证两不脱节）。 */
const robotsPolicySchema = z.enum(['respect', 'ignore']) satisfies z.ZodType<RobotsPolicyMode>;

const llmProviderSchema = z.object({
  type: z.string().min(1).describe('接口方言：openai-chat / anthropic / gemini（厂商名只是 baseUrl/model 的事实，不作 type）'),
  baseUrl: z.string().min(1).describe('接口地址'),
  model: z.string().min(1).describe('模型名'),
  apiKey: z.string().optional(), // 可选：空串/缺省统一为空串，选用时才校验
  supportsVision: z.boolean().optional()
    .describe('该模型能否看图（如 Qwen-VL）；缺省 false——文本模型收到图片会被降级成占位文字而非报错'),
  supportsTools: z.boolean().optional()
    .describe('该端点是否支持原生函数调用；缺省 true——false 时框架套文本协议兜底，纯文本端点也能用工具'),
  cacheControl: z.boolean().optional()
    .describe('是否插入显式提示缓存断点（当前仅 Anthropic 方言生效）；缺省 false。开启后按稳定前缀打 ephemeral 断点，用 cachedTokens 遥测验证收益'),
}).superRefine((provider, ctx) => {
  // 方言自行拼接版本段：anthropic 拼 /v1/messages，gemini 拼 /v1beta/models。
  // 配置只接受站点根，带版本段时响亮拒绝——不做两套写法归一。
  const root = provider.baseUrl.replace(/\/+$/, '');
  const version = provider.type === 'anthropic' ? '/v1' : provider.type === 'gemini' ? '/v1beta' : undefined;
  if (version !== undefined && root.endsWith(version)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['baseUrl'],
      message: `${provider.type} 的 baseUrl 只接受站点根，不要带 ${version}（方言会自行拼接）`,
    });
  }
});

export const userConfigSchema = z.object({
  /** 多个 LLM 后端，按数组顺序尝试；至少一项（缺了由 loader 友好报错） */
  llmProviders: z.array(llmProviderSchema).min(1).optional(),
  /** 按用途分流后端（可整块省略）：每项是 llmProviders 的下标序列，空序列非法 */
  routing: z.object({
    task: z.array(z.number().int().min(0)).min(1).optional()
      .describe('主对话用哪些后端（缺省 = llmProviders 全序列）'),
    title: z.array(z.number().int().min(0)).min(1).optional()
      .describe('会话命名这类小调用指定便宜后端；缺省同 task'),
    summarize: z.array(z.number().int().min(0)).min(1).optional()
      .describe('上下文压缩摘要用小调用指定后端；缺省同 task'),
  }).partial().optional(),
  defaults: z.object({
    maxTurns: z.number().int().positive(),
    temperature: z.number().min(0),
    topP: z.number().min(0),
    maxTokens: z.number().int().positive(),
    // 折叠投影：发送时保留全文的最近工具轮数；0=关闭（旧行为：工具结果永久全文驻留）。
    toolFreshTurns: z.number().int().min(0).default(1)
      .describe('缺省 1：只保最近一轮工具结果全文，更早的折叠为 stub（确定性重算，史实仍存全量）'),
    // 单次工具调用的挂钟截止（毫秒）：超时回喂错误继续循环，不依赖工具自觉；
    // 工具自带 timeoutMs 优先于本值，长任务工具（批量/外部下载器）靠那层声明豁免。
    toolTimeoutMs: z.number().int().min(0).default(600_000)
      .describe('缺省 10 分钟；0 表示不限，可能导致外部动作占用整轮时间'),
    maxParallelTools: z.number().int().min(1).max(64).default(8)
      .describe('同轮并发工具调用上限；按此值分批执行，防止一轮打爆接口级限流与本地句柄'),
  }),
  search: z.object({
    keys: z.object({
      tavily: z.string().min(1).optional().describe('Tavily 检索 Key'),
      serper: z.string().min(1).optional().describe('Serper 检索 Key'),
    }).optional(),
    order: z.array(z.enum(['serper', 'tavily', 'duckduckgo'])).min(1).optional()
      .describe('检索后端优先级，缺省 serper→tavily→duckduckgo；前一家失败或 0 条才换下一家'),
  }).optional(),
  /** 爬取行为（可整块省略：loader 归一成空对象后解析，缺省在本文件生效） */
  crawl: z.object({
    robots: robotsPolicySchema.default('respect').describe('robots.txt：respect=遵守（含 Crawl-delay）；ignore=个人使用跳过检查'),
    cookiesPath: z.string().min(1).optional().describe('Netscape 格式 cookies 文件路径（相对项目根）：web-render 登录态自动注入，media-download 缺省共用（yt-dlp 会写回续期）'),
    // 站点浏览态（游客 cookie + Referer 链 + 撞访客墙时预热入口页）。只记站点下发的游客态，
    // 不读用户凭据文件，也不跨进程落盘；关掉就退回"每个请求都是陌生的冷请求"。
    session: z.boolean().default(true).describe('维持站点浏览态（缺省开；微博访客墙、X 游客令牌等靠它才能匿名读到内容）'),
  }),
  /** 网络出口（可整块省略 = 直连）。 */
  network: z.object({
    proxyOnUnavailable: z.enum(['fail', 'direct']).optional()
      .describe('评测出口预检失败时的策略：缺省 direct（警告后改走真实 IP），'
        + 'fail 则不发送目标请求、直接交一份写明原因的失败结果'),
    // 只收 http(s) 形式：Node 侧的代理开关只认这两类，socks 会被静默忽略。宁在装载期拒掉，
    // 也不要同一份配置在 fetch 链路与浏览器链路上一半生效一半不生效。
    proxy: z.string().trim().min(1).refine((value) => {
      if (!URL.canParse(value)) {return false;}
      const protocol = new URL(value).protocol;
      return protocol === 'http:' || protocol === 'https:';
    }, 'proxy 需为 http:// 或 https:// 形式的绝对 URL（socks 不被 Node fetch 支持，故拒）')
      .optional()
      .describe('出站代理（如 "http://127.0.0.1:7897"）。需经 ./dsh 启动才会作用于全局 fetch（启动器据此导出环境变量）；无头浏览器与外部下载器无论怎么启动都生效'),
  }).optional(),
  /**
   * 外部插件目录（可整块省略 = 不装载）。
   *
   * 留空就是这道功能的开关：外部插件与框架同权限，它读什么文件、发什么请求、起不起子进程，
   * 框架不拦也不沙箱。所以信任必须是用户写下来的，而不是默认的。
   * 每项是相对项目根的目录，目录下的每个一级子目录为一个插件。
   */
  pluginDirs: z.array(z.string().min(1).max(200)).default([])
    .describe('缺省空=不装载外部插件。写了目录即授权其中的代码以本框架同等权限运行'),
  /**
   * 长期记忆（可整块省略，缺省在本文件生效）。
   *
   * 不设开关字段：关掉记忆就是把 memory-write 从角色工具表里去掉，再加一个布尔量会与角色
   * 名单构成两处真相（两边不一致时到底算开还是关，没人说得清）。
   */
  memory: z.object({
    dir: z.string().min(1).max(120).default('memory')
      .describe('记忆目录（相对项目根）。每条目一个 markdown，条目名由 name 拼成'),
    indexMaxChars: z.number().int().min(200).max(20_000).default(3000)
      .describe('注入系统提示的索引长度预算（字符）：超出则按序截断并告知还剩几条未列'),
  }),
  /**
   * AGENTS.md 注入（可整块省略 = 不注入）。
   *
   * 只注入通用工程德性（输出纪律、注释风格、不许编造），不注入仓库开发专属内容
   * （目录结构、构建命令）——运行时模型不开发本仓，那些对它是噪音。
   * 注入位置在系统提示末尾、记忆索引之前：AGENTS.md 变更频率低于记忆，
   * 放前面让更稳定的前缀先命中缓存。
   */
  agentsMd: z.object({
    enabled: z.boolean().default(true).describe('缺省开：把 AGENTS.md 的通用工程德性注入系统提示'),
    maxChars: z.number().int().min(500).max(20_000).default(4000)
      .describe('注入长度预算（字符）：超出则按节截断并告知还剩几节未列'),
  }),
  /** 评测适配（可整块省略 = 取下列缺省）。启动形态由平台契约规定：
   * `dsh --baseurl <地址> --key <凭据> prompt "<题目>"`，每题在独立临时目录里跑一轮。
   * 这里只放"跑之前可能要拧的旋钮"；协议细节（<hb_result> 标记、trace 行形状、产物盘点）
   * 这些细节写在 src/bench/ 中；协议契约不提供配置项。
   */
  bench: z.object({
    profile: z.string().min(1).default('bench')
      .describe('缺省 bench：评测角色文件（profiles/bench.json，缺文件即装配报错，不静默换角色）'),
    providerIndex: z.number().int().min(0).default(0)
      .describe('继承 llmProviders 中哪一项的视觉/工具能力声明，缺省 0'),
    model: z.string().min(1).optional()
      .describe('模型名覆盖；平台参数不含模型名，缺省由 GET /models 决定；探测失败直接报错，不回退日常配置名'),
    supportsVision: z.boolean().optional()
      .describe('平台模型能否看图；未写时继承指定 provider 的声明，视觉题必须确认并开启'),
    supportsTools: z.boolean().optional()
      .describe('平台端点是否支持原生 tool_calls；未写时继承指定 provider，false 时套文本协议兜底'),
    platformLimitMs: z.number().int().positive().max(3_600_000).default(60_000)
      .describe('题目硬限时；Runner 不传时采用预置默认值'),
    budgetMs: z.number().int().min(10_000).max(3_600_000).default(52_000)
      .describe('本地整题挂钟预算，含收尾，须低于数据集硬限时'),
    toolResultReserveMs: z.number().int().min(1_000).max(300_000).default(8_000)
      .describe('模型收束预留：工作期限前这段时间不再执行工具'),
    finalizeReserveMs: z.number().int().min(1_000).max(300_000).default(4_000)
      .describe('预算末尾留给轨迹/产物/镜像/结果块的时间，预算不足时不再开新轮'),
    toolCapMs: z.number().int().min(1_000).max(600_000).default(12_000)
      .describe('单次工具调用硬顶：连"工具自声明优先"的豁免也封顶——限时环境里一个长下载能吃光整题预算'),
    maxWebFetchCalls: z.number().int().min(0).max(100).default(6)
      .describe('单题真实网页抓取次数上限（缺省 6，0=不限）；缓存命中不计数，用尽后工具回 [budget] 拒绝执行'),
    maxWebSearchCalls: z.number().int().min(0).max(100).default(12)
      .describe('单题真实检索次数上限（缺省 12，0=不限）；缓存命中不计数，用尽后工具回 [budget] 拒绝执行'),
    persist: z.boolean().default(true)
      .describe('是否把本题材料镜像到持久目录，缺省开'),
    persistDir: z.string().min(1).max(120).default('bench-runs')
      .describe('持久评测材料目录（相对项目根）'),
  }),
  /** trace 行为（可整块省略）：新会话默认名 session_N；autoTitle 控制首轮后 AI 是否自动改标题 */
  trace: z.object({
    autoTitle: z.boolean().default(true).describe('首轮结束后用小调用给会话起标题（默认开）；关闭则保留 session_N 默认名'),
  }),
  /** 网络响应缓存（可整块省略，省略=开启且取下列默认值；关闭请写 enabled: false） */
  cache: z.object({
    enabled: z.boolean().default(true).describe('是否缓存 web-fetch / web-search 的结果'),
    ttlHours: z.number().min(0.01).default(6).describe('强新鲜期（小时）：期内直接命中不发网络；过期后若有 ETag 则条件再验证'),
    maxEntries: z.number().int().positive().default(500).describe('最多保留条目数，超出按最旧淘汰'),
    maxMb: z.number().positive().default(64).describe('缓存目录体积上限（MB）'),
    dir: z.string().min(1).default('.cache/web').describe('缓存目录（相对项目根）'),
  }),
  profile: z.string().min(1),
  traceDir: z.string().min(1),
});

export type UserConfig = z.infer<typeof userConfigSchema>;
