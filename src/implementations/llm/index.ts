/**
 * Public surface of the LLM module.
 *
 * Contract: `AgentLoop` depends only on the {@link LLMProvider} interface;
 * concrete backends are selected by the factory and wired in `main.ts`.
 */

export { OpenAICompatibleProvider } from './openai-compatible.js';
export type { OpenAICompatibleOptions } from './openai-compatible.js';

export { default as DeepSeekProvider } from './deepseek-provider.js';
export type { DeepSeekProviderOptions } from './deepseek-provider.js';

export { ModelScopeProvider } from './modelscope-provider.js';
export type { ModelScopeProviderOptions } from './modelscope-provider.js';

export { createLLMProvider } from './factory.js';
export type { LLMProviderConfig } from './factory.js';

export { LLMProviderRouter } from './router.js';
export { buildAssistantMessage, buildToolCall, ScriptedLLMProvider } from './scripted-provider.js';
