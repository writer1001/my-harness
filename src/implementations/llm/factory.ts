/**
 * factory.ts —— 接口方言工厂
 *
 * 选型集中在这一个函数：type 字段选的是**接口方言**而不是厂商——厂商只是 baseUrl、
 * model、凭据三个事实，"哪家厂商"不配拥有代码分支。新增方言在这里加一支即可，
 * 装配层不必认识任何具体实现类。类型不认识时报错带上收到的值与合法清单。
 *
 * supportsTools=false 的条目在这里套文本协议装饰器：工具轴的兜底是装配决策，
 * 不泄漏进方言实现，也不泄漏进 Router 与循环。
 */
import type { LLMProvider } from '../../types/index.js';
import { AnthropicProvider } from './anthropic-provider.js';
import { GeminiProvider } from './gemini-provider.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { TextToolProtocolProvider } from './tool-text-protocol.js';

export interface LLMProviderConfig {
  readonly type: string;             // 接口方言：openai-chat / anthropic / gemini
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly supportsVision?: boolean; // 缺省 false：不声明就当只能处理文字
  readonly supportsTools?: boolean;  // 缺省 true；false 时套文本协议兜底
  readonly cacheControl?: boolean;   // 缺省 false；仅 Anthropic 方言据此打显式缓存断点
  readonly fetchImpl?: typeof fetch; // 测试注入
}

/** 方言清单：报错文案与文档同源于此，避免两处漂移。 */
export const LLM_DIALECTS = ['openai-chat', 'anthropic', 'gemini'] as const;

export function createLLMProvider(config: LLMProviderConfig): LLMProvider {
  const shared = {
    name: config.type,
    apiKey: config.apiKey,
    model: config.model,
    baseUrl: config.baseUrl,
    ...(config.supportsVision !== undefined ? { supportsVision: config.supportsVision } : {}),
    ...(config.fetchImpl !== undefined ? { fetchImpl: config.fetchImpl } : {}),
  };

  let provider: LLMProvider;
  switch (config.type) {
    case 'openai-chat': {
      provider = new OpenAICompatibleProvider(shared);
      break;
    }
    case 'anthropic': {
      provider = new AnthropicProvider({
        ...shared, name: config.type,
        ...(config.cacheControl !== undefined ? { cacheControl: config.cacheControl } : {}),
      });
      break;
    }
    case 'gemini': {
      provider = new GeminiProvider({ ...shared, name: config.type });
      break;
    }
    default:
      throw new Error(`不支持的 LLM 接口方言 "${config.type}"（可用：${LLM_DIALECTS.join(' / ')}）`);
  }

  return config.supportsTools === false ? new TextToolProtocolProvider(provider) : provider;
}
