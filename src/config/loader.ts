/**
 * loader.ts —— 配置读入并解析成运行期形状
 *
 * 用户配置的单一入口：文件、JSONC 解析、形状校验，最后产出解析完毕的配置对象。
 * 人手填的单位在这里换算成内部单位——小时成毫秒、兆成字节、相对目录成绝对路径，
 * 之后没有任何一层需要再解析一次。
 *
 * 读哪里、谁覆盖谁也在这一层定死：命令行指定则用之，否则依次找 工作目录/config.json、
 * 项目根/config.json，都缺才报错要求新建——开发期不支持无配置运行。命令行对角色与历史
 * 目录的覆盖在解析之后应用，优先级最高。
 */

import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { userConfigSchema, type UserConfig } from './schema.js';
import { parseJsonc } from '../utils/jsonc.js';
import { projectRoot } from '../utils/project-root.js';
import type { CacheConfig, RobotsPolicyMode,
  SearchBackendName,
} from '../types/index.js';

/** JSONC 解析结果里的对象判定：只认普通对象，数组与 null 不是配置块。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 人类单位与运行期单位的换算基数（配置写小时/兆，运行态用毫秒/字节）。 */
export const HOUR_MS = 3_600_000;
export const MB_BYTES = 1024 * 1024;

/** 缺省配置文件名：--config 未指定时按此名查找；main.ts 共用同一名字。 */
export const CONFIG_FILE_NAME = 'config.json';

/**
 * 配置里的缓存块用人能写的单位，运行态用可直接算的单位。换算公式只住这一处：
 * 装载层正向换算，面板设置页读写两个方向都要用，两处各写各的迟早漂移成"界面显示 6 小时、实际 6 毫秒"。
 */
export const hoursToMs = (hours: number): number => Math.round(hours * HOUR_MS);
export const msToHours = (ms: number): number => Math.round(ms / (HOUR_MS / 10)) / 10;
export const mbToBytes = (mb: number): number => mb * MB_BYTES;
export const bytesToMb = (bytes: number): number => bytes / MB_BYTES;

export interface ResolvedLLMProvider {
  /** 接口方言标识，如 openai-chat。 */
  readonly type: string;
  /** 服务端点地址。 */
  readonly baseUrl: string;
  /** 模型名。 */
  readonly model: string;
  /** 凭据；空串表示未配置，在使用时报错。 */
  readonly apiKey: string;
  readonly supportsVision: boolean;  // 缺省 false（当作文本模型）
  readonly supportsTools: boolean;   // 缺省 true；false 时工厂套文本协议兜底
  readonly cacheControl: boolean;    // 缺省 false；仅 Anthropic 方言据此打显式缓存断点
}

/** 按用途分流的后端序列（llmProviders 下标）；缺项 = 回退全序列。 */
export interface ResolvedRouting {
  /** 主任务可用的后端下标序列。 */
  readonly task?: readonly number[];
  /** 标题生成可用的后端下标序列。 */
  readonly title?: readonly number[];
  /** 摘要压缩可用的后端下标序列。 */
  readonly summarize?: readonly number[];
}

export interface ResolvedDefaults {
  /** 单次任务的最大模型轮数。 */
  readonly maxTurns: number;
  /** 采样温度。 */
  readonly temperature: number;
  /** 核采样概率阈值。 */
  readonly topP: number;
  /** 单次生成的 token 上限。 */
  readonly maxTokens: number;
  readonly toolFreshTurns: number;   // 折叠投影：保留全文的最近工具轮数（0=关闭）
  readonly toolTimeoutMs: number;    // 单次工具调用挂钟截止（0=不限），工具自带值优先
  readonly maxParallelTools: number; // 同轮并发工具调用上限（分批执行）
}

/** 评测适配层的运行参数（缺省在此定死，schema 只做形状把关）。 */
export interface ResolvedBench {
  readonly profile: string;        // bench 模式的角色名
  readonly providerIndex: number;  // 继承哪一项 provider 的能力声明
  /** 题目硬限时；Runner 不传时取配置的默认值。 */
  readonly platformLimitMs: number;
  readonly toolResultReserveMs: number; // 工具停止后留给模型收束
  readonly budgetMs: number;       // 整题挂钟预算（到点取消收场，留收尾时间）
  readonly finalizeReserveMs: number;
  readonly toolCapMs: number;      // 单次工具调用硬顶（连自声明豁免也封顶）
  readonly maxWebFetchCalls: number;  // 单题真实抓取配额（0=不限）
  readonly maxWebSearchCalls: number; // 单题真实检索配额（0=不限）
  readonly persist: boolean;
  readonly persistDir: string;
  readonly supportsVision?: boolean;
  readonly supportsTools?: boolean;
  readonly model?: string;         // 显式模型名（省略走探测链）
}

export interface ResolvedConfig {
  readonly llmProviders: readonly ResolvedLLMProvider[];
  readonly routing?: ResolvedRouting;   // 省略 = 三用途共用全序列（与分流前的行为一致）
  readonly defaults: ResolvedDefaults;
  readonly profile: string;
  /** 检索凭据按后端名索引；缺 Key 的后端不启用，DuckDuckGo 免 Key 不在此列。 */
  readonly searchKeys: Readonly<Partial<Record<SearchBackendName, string>>>;
  readonly searchOrder: readonly SearchBackendName[]; // 检索兜底顺序（缺省 serper→tavily→duckduckgo）
  readonly traceDir: string;
  readonly crawlRobots: RobotsPolicyMode;   // 缺省 respect（crawl 块省略时）
  readonly crawlCookiesPath?: string;       // 省略 = 不注入登录态
  readonly crawlSession: boolean;           // 站点浏览态（游客 cookie/Referer/预热），缺省开
  readonly proxyOnUnavailable?: 'fail' | 'direct';
  readonly networkProxy?: string;          // 省略 = 直连；启用时由启动器导出为环境变量
  readonly pluginDirs: readonly string[];   // 外部插件目录（空 = 不装载，也是信任开关）
  readonly memoryDir: string;              // 长期记忆目录（缺省 memory）
  readonly memoryIndexMaxChars: number;     // 注入系统提示的记忆索引长度预算
  readonly agentsMdEnabled: boolean;        // 是否把 AGENTS.md 通用工程德性注入系统提示
  readonly agentsMdMaxChars: number;        // 注入长度预算
  readonly traceAutoTitle: boolean;         // 首轮后 AI 自动命名（缺省开）
  readonly cache: CacheConfig;              // 已解析为绝对目录与毫秒/字节单位
  readonly bench: ResolvedBench;            // 评测适配层参数（见 src/bench/）
  /**
   * 高成本工具的单题配额（0=不限）。
   *
   * 只在 bench 作用域注入：配额的理由是"题内够用即可"，日常 REPL 没有"题"这个边界，
   * 工具实例跨消息常驻，按题限额会把长期会话在第 7 次抓取时掐断。
   */
  readonly webFetchQuota: number;
  readonly webSearchQuota: number;
}

export interface LoadConfigOverrides {
  readonly profile?: string;
  readonly traceDir?: string;
}

export async function loadConfig(
  configPath?: string,
  overrides: LoadConfigOverrides = {},
): Promise<ResolvedConfig> {
  const fromFile: UserConfig = configPath !== undefined
    ? await readConfigFile(configPath)
    : await readDefaultConfig();

  const rawProviders = fromFile.llmProviders ?? [];
  if (rawProviders.length === 0) {
    throw new Error('未配置任何 LLM provider：请在配置文件提供至少一项 llmProviders');
  }
  const llmProviders = rawProviders.map((provider) => ({
    type: provider.type,
    baseUrl: provider.baseUrl,
    model: provider.model,
    apiKey: provider.apiKey ?? '',
    supportsVision: provider.supportsVision ?? false,
    supportsTools: provider.supportsTools ?? true,
    cacheControl: provider.cacheControl ?? false,
  }));

  const routing = resolveRouting(fromFile.routing, llmProviders.length);

  // 缓存缺省值只在 schema.ts 声明一处；本层只做单位换算（小时→毫秒、MB→字节、目录→绝对路径）。
  const cache = {
    enabled: fromFile.cache.enabled,
    ttlMs: hoursToMs(fromFile.cache.ttlHours),
    maxEntries: fromFile.cache.maxEntries,
    maxBytes: mbToBytes(fromFile.cache.maxMb),
    dir: resolve(projectRoot(), fromFile.cache.dir),
  };

  return {
    llmProviders,
    ...(routing !== undefined ? { routing } : {}),
    defaults: {
      maxTurns: fromFile.defaults.maxTurns,
      temperature: fromFile.defaults.temperature,
      topP: fromFile.defaults.topP,
      maxTokens: fromFile.defaults.maxTokens,
      toolFreshTurns: fromFile.defaults.toolFreshTurns,
      toolTimeoutMs: fromFile.defaults.toolTimeoutMs,
      maxParallelTools: fromFile.defaults.maxParallelTools,
    },
    profile: overrides.profile ?? fromFile.profile,
    // 缺省顺序：有凭据的两家排在免 Key 的 DuckDuckGo 前面（工厂会跳过没凭据的）。
    searchKeys: {
      ...(fromFile.search?.keys?.tavily !== undefined ? { tavily: fromFile.search.keys.tavily } : {}),
      ...(fromFile.search?.keys?.serper !== undefined ? { serper: fromFile.search.keys.serper } : {}),
    },
    searchOrder: fromFile.search?.order ?? ['serper', 'tavily', 'duckduckgo'],
    traceDir: overrides.traceDir ?? fromFile.traceDir,
    crawlRobots: fromFile.crawl.robots,
    crawlSession: fromFile.crawl.session,
    traceAutoTitle: fromFile.trace.autoTitle,
    ...(fromFile.crawl.cookiesPath !== undefined ? { crawlCookiesPath: fromFile.crawl.cookiesPath } : {}),
    ...(fromFile.network?.proxyOnUnavailable !== undefined ? { proxyOnUnavailable: fromFile.network.proxyOnUnavailable } : {}),
    ...(fromFile.network?.proxy !== undefined ? { networkProxy: fromFile.network.proxy } : {}),
    pluginDirs: fromFile.pluginDirs,
    memoryDir: fromFile.memory.dir,
    memoryIndexMaxChars: fromFile.memory.indexMaxChars,
    agentsMdEnabled: fromFile.agentsMd.enabled,
    agentsMdMaxChars: fromFile.agentsMd.maxChars,
    cache,
    // 日常装配不限额；benchScopedConfig 才会注入题内配额（见 src/bench/）。
    webFetchQuota: 0,
    webSearchQuota: 0,
    bench: {
      profile: fromFile.bench.profile,
      providerIndex: fromFile.bench.providerIndex,
      platformLimitMs: fromFile.bench.platformLimitMs,
      budgetMs: fromFile.bench.budgetMs,
      finalizeReserveMs: fromFile.bench.finalizeReserveMs,
      toolResultReserveMs: fromFile.bench.toolResultReserveMs,
      toolCapMs: fromFile.bench.toolCapMs,
      maxWebFetchCalls: fromFile.bench.maxWebFetchCalls,
      maxWebSearchCalls: fromFile.bench.maxWebSearchCalls,
      persist: fromFile.bench.persist,
      persistDir: fromFile.bench.persistDir,
      ...(fromFile.bench.supportsVision !== undefined ? { supportsVision: fromFile.bench.supportsVision } : {}),
      ...(fromFile.bench.supportsTools !== undefined ? { supportsTools: fromFile.bench.supportsTools } : {}),
      ...(fromFile.bench.model !== undefined ? { model: fromFile.bench.model } : {}),
    },
  };
}

/**
 * routing 的下标越界在装载期就拒：装配时才发现指向不存在的后端，错误会爆在
 * 离根因很远的地方；而"哪个下标超出几项"这句话在配置层完全可判定。
 */
function resolveRouting(raw: UserConfig['routing'], count: number): ResolvedRouting | undefined {
  if (raw === undefined) {return undefined;}
  const check = (seq: readonly number[] | undefined, label: string): readonly number[] | undefined => {
    if (seq === undefined) {return undefined;}
    const worst = seq.find((i) => i >= count);
    if (worst !== undefined) {throw new Error(`routing.${label} 引用了后端下标 ${worst}，但 llmProviders 只有 ${count} 项`);}
    return seq;
  };
  const task = check(raw.task, 'task');
  const title = check(raw.title, 'title');
  const summarize = check(raw.summarize, 'summarize');
  return {
    ...(task !== undefined ? { task } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(summarize !== undefined ? { summarize } : {}),
  };
}

/**
 * 缺省配置的候选顺序（纯函数，供测试钉序）：工作目录优先，项目根兜底。
 * 兜底是评测线的前置：bench 每题在临时目录启动，没有仓库根这条就根本读不到配置；
 * 顺带修掉"从别的目录 ./dsh 报缺配置"的旧毛病。dsh 启动器的取信顺序与此同步（两处一个口径）。
 */
export function defaultConfigCandidates(cwdDir: string, rootDir: string): readonly string[] {
  const local = resolve(cwdDir, CONFIG_FILE_NAME);
  const repo = resolve(rootDir, CONFIG_FILE_NAME);
  return local === repo ? [repo] : [local, repo];
}

async function readDefaultConfig(): Promise<UserConfig> {
  for (const path of defaultConfigCandidates(process.cwd(), projectRoot())) {
    if (await pathExists(path)) {return readConfigFile(path);}
  }
  throw new Error(`未找到 ${CONFIG_FILE_NAME}（已尝试：${defaultConfigCandidates(process.cwd(), projectRoot()).join('、')}）；字段示例见 README`);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readConfigFile(path: string): Promise<UserConfig> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`无法读取配置文件 ${path}: ${reason}`);
  }

  let document: unknown;
  try {
    document = parseJsonc(raw);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`配置文件 ${path} 不是合法 JSON: ${reason}`);
  }

  // 旧键必须响亮拒绝：zod 默认剥掉未声明的键，旧写法 search.apiKey 会静默变成
  // "没有检索凭据"，web-search 悄悄降级到 DuckDuckGo，成绩塌方却不报错。
  // 与 resolveDir 越界、preset 名字写错同级——配置迁移不允许走无声路。
  if (isRecord(document)) {
    const search = document['search'];
    if (isRecord(search)) {
      for (const legacy of ['apiKey', 'serperKey'] as const) {
        if (Object.hasOwn(search, legacy)) {
          throw new Error(
            `配置文件 ${path} 使用了已迁移的键 search.${legacy}；`
            + `请改为 search.keys.${legacy === 'apiKey' ? 'tavily' : 'serper'}（其余凭据键一并移入 search.keys）`,
          );
        }
      }
    }
    // 带字段缺省的六块归一成空对象再解析："整块省略"与"块在但字段缺"成为同一形状，
    // 缺省值由 schema 的 .default() 一处触发，loader 不再另存一份。
    for (const block of ['crawl', 'cache', 'memory', 'agentsMd', 'trace', 'bench'] as const) {
      if (document[block] === undefined) {document[block] = {};}
    }
  }

  const parsed = userConfigSchema.safeParse(document);
  if (!parsed.success) {
    throw new Error(`配置文件 ${path} 不符合 schema: ${parsed.error.message}`);
  }
  return parsed.data;
}
