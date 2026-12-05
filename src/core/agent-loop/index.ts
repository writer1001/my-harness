/**
 * Public surface of the agent loop module.
 *
 * Contract: consumers construct `AgentLoop` from here; wiring of providers,
 * sessions and tools happens in `main.ts`.
 */

export { AgentLoop } from './agent-loop.js';
export type { AgentLoopOptions, AgentRunResult, AgentEvent, AgentEventHandler, ModelDefaults } from './agent-loop.js';

export { compactSession } from './compact.js';

export { projectForModel, FOLD_MIN_CHARS } from './fold.js';
export type { FoldPlan } from './fold.js';
