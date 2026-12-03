/**
 * deepseek-provider.ts —— DeepSeek 后端（OpenAI 兼容）。
 * 只提供 DeepSeek 的构造；baseUrl/model 由 config 传入，不再有出厂默认。
 */
import { OpenAICompatibleProvider } from './openai-compatible.js';

export interface DeepSeekProviderOptions {
  readonly apiKey: string;
  readonly model: string;      // 必填（由 config 写全）
  readonly baseUrl: string;    // 必填（由 config 写全）
  readonly supportsVision?: boolean;
  readonly fetchImpl?: typeof fetch;
}

export default class DeepSeekProvider extends OpenAICompatibleProvider {
  constructor(options: DeepSeekProviderOptions) {
    super({
      name: 'deepseek',
      apiKey: options.apiKey,
      model: options.model,
      baseUrl: options.baseUrl,
      ...(options.supportsVision !== undefined ? { supportsVision: options.supportsVision } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    });
  }
}
