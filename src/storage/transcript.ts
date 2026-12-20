/**
 * The transcript store's public surface: re-exports only. Each job lives in its own module
 * (docs/superpowers/plans/2026-12-20-transcript-store-split.md). Callers keep importing this file
 * (or storage/index.ts, which re-exports from here), so `vi.mock(".../storage/transcript.js")` and
 * `vi.spyOn(transcript, ...)` still intercept every caller outside src/storage. Calls between the store's
 * own modules import each other directly and are not intercepted (as before the split, when they were
 * same-module calls).
 */
export {
  AUTOPILOT_STOP_REASONS,
  type AutopilotSignals,
  type AutopilotStopReason,
  getLastIdealRun,
  type PersistedAutopilot,
  type PersistedIdealRun,
  persistIdealRun,
} from "./ideal-run-record.js";
export { getSessionChain, getSessionChainInfos, type SessionChainNode } from "./session-chain.js";
export {
  getLastApprovedPlan,
  getLastTodoWriteArgs,
  persistApprovedPlan,
  sessionUsedFlowWorkflow,
} from "./session-plan-state.js";
export { buildChatEntries } from "./transcript-chat-entries.js";
export {
  appendCompaction,
  loadLatestCompaction,
  revertLatestCompaction,
  setLatestCompactionShrink,
} from "./transcript-compactions.js";
export {
  loadRawTranscript,
  loadSessionChainTranscriptState,
  loadTranscript,
  loadTranscriptState,
} from "./transcript-load.js";
export { appendMessages, appendSystemMessage, getNextMessageSequence } from "./transcript-messages.js";
export {
  markLatestPendingMessageErrored,
  markMessageCompleted,
  markMessageErrored,
  markToolCallErrored,
  persistMessageWriteAhead,
  persistToolCallWriteAhead,
  persistToolResultWriteAhead,
  sweepStalePendingRows,
} from "./transcript-write-ahead.js";
