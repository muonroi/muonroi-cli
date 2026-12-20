// Open one top-level prepareStep (attempt split,
// docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md): refresh the working-context
// protection, restore the replayed history when a step must keep it, project the task context,
// reset the per-step chunk counter, report sub-session progress, then build the step's view
// (convergence mirror, capability-sanitized history, preservation and current-turn tool ids).
// `preserved` is the first pipeline stage: PRESERVE_FULL_CONTEXT, or a pinned replay, hands
// the sanitized history back before any compaction. Moved verbatim from
// tool-engine-prepare-step.ts. Must not import tool-engine.ts or message-processor.ts.
import type { ModelMessage } from "ai";
import type { ProviderCapabilities } from "../providers/capabilities.js";
import { logger } from "../utils/logger.js";
import { readContextPreservation } from "./context-preservation.js";
import { buildConvergenceMirror } from "./convergence-mirror.js";
import type { HistoryReplay, RequestHistory } from "./request-history.js";
import type { StickyAnnotations } from "./scope-reminder.js";
import type { TaskContext } from "./task-context.js";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";
import type { AttemptState, StepCx, StreamCallState } from "./tool-engine-state.js";
import type { StepResult } from "./tool-engine-step-seal.js";

/** Values of the enclosing stream call the step view reads. */
export interface StepViewContext {
  deps: MessageProcessorDeps;
  taskContext: TaskContext;
  turnCaps: ProviderCapabilities;
  stickyAnnotations: StickyAnnotations;
  requestHistory: RequestHistory | undefined;
  historyReplay: HistoryReplay | undefined;
}

/** Opens step `sn`: history view, per-step resets, mirror, sanitized history, tool ids. */
export async function beginStep(
  attempt: AttemptState,
  stream: StreamCallState,
  cx: StepViewContext,
  sn: number,
  stepMessages: ModelMessage[],
): Promise<StepCx> {
  const { deps, taskContext, turnCaps, stickyAnnotations, requestHistory, historyReplay } = cx;
  if (taskContext.working.active()) await taskContext.refreshProtection();
  const preservation = readContextPreservation(stepMessages);
  if (
    preservation.preserveFullContext ||
    preservation.keepToolIds.length > 0 ||
    taskContext.working.active() ||
    taskContext.working.retainedToolIds().length > 0
  ) {
    requestHistory?.clear();
    if (historyReplay) {
      stepMessages = historyReplay.restore(stepMessages);
      stream.historyReplayRestored = true;
    }
  }
  taskContext.working.setSource(stepMessages);
  if (taskContext.enabled) stepMessages = taskContext.working.project(stepMessages);
  attempt.chunksThisStep = 0;
  if (deps.isSubSession) {
    logger.info("orchestrator", "Sub-session executing tool round", {
      stepNumber: sn,
      maxToolRounds: deps.maxToolRounds,
    });
    deps.emitSubagentStatus({
      agent: "sub-session",
      description: `Running sub-session task...`,
      detail: `[Sub-Session] Executing tool round ${sn + 1} of ${deps.maxToolRounds}...`,
    });
  }
  // Compute the mirror once per prepareStep call. Empty on early steps
  // or when there's no overlap signal — see buildConvergenceMirror.
  const _mirrorNote = buildConvergenceMirror(stepMessages, { stepNumber: sn });
  const stripped = turnCaps.sanitizeHistory(stepMessages) as typeof stepMessages;
  // Task 4b — every attach site below runs on the post-compaction
  // view: re-append earlier steps' annotations FIRST, then attach.
  const stickyAttach = (msgs: ModelMessage[], note: string): ModelMessage[] =>
    stickyAnnotations.attach(stickyAnnotations.reapply(msgs), note);

  // Agent-controlled veto (PRESERVE) or lighter selective keep (KEEP_TOOL_IDS) for this turn's B4 compaction.
  // PRESERVE_FULL_CONTEXT skips the compactor entirely (full history).
  // KEEP_TOOL_IDS: id1,id2 (from prior stub " (id=...) ") protects only those specific tool results
  // without the cost of a full veto. Parsed from reasoning or assistant note.
  const { preserveFullContext: hasPreserve, keepToolIds: preservationIds } = readContextPreservation(stripped);
  const keepToolIds = [...new Set([...preservationIds, ...taskContext.working.retainedToolIds()])];
  const currentTurnToolIds: string[] = [];
  for (let i = stepMessages.length - 1; i >= 0; i--) {
    const message = stepMessages[i]!;
    if (message.role === "user") break;
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool-result") currentTurnToolIds.push(part.toolCallId);
    }
  }
  return {
    sn,
    stepMessages,
    mirrorNote: _mirrorNote,
    stripped,
    stickyAttach,
    hasPreserve,
    keepToolIds,
    currentTurnToolIds,
    // Set by compactStep before any later stage reads them.
    envelopeChars: 0,
    compacted: stripped,
    coalesced: stripped,
  };
}

/** PRESERVE_FULL_CONTEXT or a pinned replay: the sanitized history, uncompacted. */
export function preserved(s: StepCx, stream: StreamCallState, cx: StepViewContext): StepResult | undefined {
  const { historyReplay } = cx;
  const { stripped, hasPreserve, keepToolIds } = s;
  // A replay may omit entire old tool pairs. Once explicitly pinned,
  // keep the restored prefix for this turn; the compactor's history
  // slice runs before its per-result KEEP filtering and could drop
  // that restored pair again (cross-turn-request-history: old-0).
  if (hasPreserve || (stream.historyReplayRestored && (historyReplay?.savedChars ?? 0) > 0 && keepToolIds.length > 0)) {
    return { messages: stripped };
  }
  return undefined;
}
