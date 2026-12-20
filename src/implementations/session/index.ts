/**
 * Public surface of the session module.
 *
 * Contract: consumers import `Session` and `createMessage` from here so the
 * file layout inside `implementations/session` stays an implementation detail.
 */

export { createMessage, createSystemMessage,createSummaryMessage, isOriginalSystem, isSummaryMessage, SUMMARY_KIND } from './message-factory.js';
export type { CreateMessageInput } from './message-factory.js';
export { compactionStart } from './session.js';
export { Session } from './session.js';
export type { SessionOptions, CompactionIds } from './session.js';
