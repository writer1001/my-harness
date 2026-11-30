import type { LLMProvider } from '../../types/index.js';
import DeepSeekProvider from './deepseek-provider.js';
import { ModelScopeProvider } from './modelscope-provider.js';

export interface LLMProviderConfig {
  readonly type: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
}

export function createLLMProvider(config: LLMProviderConfig): LLMProvider {
  if (config.type === 'deepseek') {
    return new DeepSeekProvider({ apiKey: config.apiKey, model: config.model, baseUrl: config.baseUrl });
  }
  if (config.type === 'modelscope') {
    return new ModelScopeProvider({ apiKey: config.apiKey, model: config.model, baseUrl: config.baseUrl });
  }
  throw new Error(`尚未支持的 LLM provider 类型 "${config.type}"`);
}
