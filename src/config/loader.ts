import { readFile, stat } from 'node:fs/promises';
import { userConfigSchema, type UserConfig } from './schema.js';
import { parseJsonc } from '../utils/jsonc.js';

export interface ResolvedLLMProvider {
  readonly type: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;    // 空串 = 未配，fail-at-use
}

export interface ResolvedDefaults {
  readonly maxTurns: number;
  readonly temperature: number;
  readonly topP: number;
  readonly maxTokens: number;
}

export interface ResolvedSearchApiKey {
  readonly type: string;
  readonly apiKey: string;
}

export interface ResolvedConfig {
  readonly llmProviders: readonly ResolvedLLMProvider[];
  readonly defaults: ResolvedDefaults;
  readonly profile: string;
  readonly searchProvider: 'duckduckgo' | 'tavily';
  readonly searchApiKeys: readonly ResolvedSearchApiKey[];
  readonly traceDir: string;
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
  }));

  return {
    llmProviders,
    defaults: {
      maxTurns: fromFile.defaults.maxTurns,
      temperature: fromFile.defaults.temperature,
      topP: fromFile.defaults.topP,
      maxTokens: fromFile.defaults.maxTokens,
    },
    profile: overrides.profile ?? fromFile.profile,
    searchProvider: fromFile.search.provider,
    searchApiKeys: fromFile.search.apiKeys,
    traceDir: overrides.traceDir ?? fromFile.traceDir,
  };
}

async function readDefaultConfig(): Promise<UserConfig> {
  if (!(await pathExists('config.json'))) {
    throw new Error('未找到 config.json：请在项目根目录新建一份（字段示例见 README）');
  }
  return readConfigFile('config.json');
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

  const parsed = userConfigSchema.safeParse(document);
  if (!parsed.success) {
    throw new Error(`配置文件 ${path} 不符合 schema: ${parsed.error.message}`);
  }
  return parsed.data;
}
