/**
 * modelscope-provider.ts —— ModelScope（魔搭）后端（OpenAI 兼容）。
 * baseUrl/model 由 config 传入，无出厂默认。
 */
import { OpenAICompatibleProvider } from './openai-compatible.js';

export interface ModelScopeProviderOptions {
  readonly apiKey: string;
  readonly model: string;      // 必填
  readonly baseUrl: string;    // 必填（如 https://api-inference.modelscope.cn/v1）
  readonly supportsVision?: boolean;
  readonly fetchImpl?: typeof fetch;
}

export class ModelScopeProvider extends OpenAICompatibleProvider {
  constructor(options: ModelScopeProviderOptions) {
    super({
      name: 'modelscope',
      apiKey: options.apiKey,
      model: options.model,
      baseUrl: options.baseUrl,
      ...(options.supportsVision !== undefined ? { supportsVision: options.supportsVision } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    });
  }
}
