/**
 * factory.ts —— 按配置里的类型字段选后端
 *
 * 选型集中在这一个函数：新增后端继承公共基类、在这里加一个分支即可，装配层不必
 * 认识任何具体实现类。类型不认识时报错带上收到的值，配置写错能当场定位。
 */

import type { LLMProvider } from '../../types/index.js';
import DeepSeekProvider from './deepseek-provider.js';
import { ModelScopeProvider } from './modelscope-provider.js';

export interface LLMProviderConfig {
  readonly type: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly supportsVision?: boolean;   // 缺省 false：不声明就当只能处理文字
}

export function createLLMProvider(config: LLMProviderConfig): LLMProvider {
  const shared = {
    apiKey: config.apiKey,
    model: config.model,
    baseUrl: config.baseUrl,
    ...(config.supportsVision !== undefined ? { supportsVision: config.supportsVision } : {}),
  };
  if (config.type === 'deepseek') {
    return new DeepSeekProvider(shared);
  }
  if (config.type === 'modelscope') {
    return new ModelScopeProvider(shared);
  }
  throw new Error(`尚未支持的 LLM provider 类型 "${config.type}"`);
}
