/**
 * Public surface of the LLM module.
 *
 * Contract: `AgentLoop` depends only on the {@link LLMProvider} interface;
 * concrete dialects are selected by the factory and wired in `app/runtime`.
 */

export { OpenAICompatibleProvider } from './openai-compatible.js';
export type { OpenAICompatibleOptions } from './openai-compatible.js';

export { AnthropicProvider } from './anthropic-provider.js';
export type { AnthropicProviderOptions } from './anthropic-provider.js';

export { GeminiProvider } from './gemini-provider.js';
export type { GeminiProviderOptions } from './gemini-provider.js';

export { TextToolProtocolProvider } from './tool-text-protocol.js';

export { createLLMProvider, LLM_DIALECTS } from './factory.js';
export type { LLMProviderConfig } from './factory.js';

export { endpointUrl } from './endpoint.js';
export { probeModels } from './models.js';
export type { ModelProbeOptions, ModelProbeResult } from './models.js';

export { createProxyFetch, isTlsFailure } from './proxy-fetch.js';
export type { ProxyFetchOptions } from './proxy-fetch.js';

export { LLMProviderRouter } from './router.js';
export type { LLMProviderRouterOptions } from './router.js';
export { buildAssistantMessage, buildToolCall, ScriptedLLMProvider } from './scripted-provider.js';
