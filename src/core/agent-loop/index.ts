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

// 适配层（bench/面板）从窗口里取纯文本时要用的唯一投影函数；不导出它们会诱使上层深路径 import 或重写一份。
export { extractText } from './messages.js';
