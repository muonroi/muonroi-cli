// The top-level streamText `prepareStep` of one executeToolEngine stream call
// (phase-2 split, docs/superpowers/plans/2026-12-19-tool-engine-phase2.md):
// history replay, steering injection, scope / repetition / completion reminders,
// capability sanitizing, B4 compaction with hysteresis and the compaction consult,
// and prompt caching. Moved verbatim from tool-engine.ts with computeEnvelopeChars;
// turn / attempt / stream-call locals are read through the tool-engine-state objects.
// Must not import tool-engine.ts or message-processor.ts.
import type { ModelMessage, PrepareStepFunction, ToolSet } from "ai";
import type { ProviderCapabilities } from "../providers/capabilities.js";
import { logger } from "../utils/logger.js";
import { readContextPreservation } from "./context-preservation.js";
import { buildConvergenceMirror } from "./convergence-mirror.js";
import type { HistoryReplay, RequestHistory } from "./request-history.js";
import type { StickyAnnotations } from "./scope-reminder.js";
import type { TaskContext } from "./task-context.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type { AttemptState, StepCx, StreamCallState, TurnState } from "./tool-engine-state.js";
import { compactStep } from "./tool-engine-step-compaction.js";
import { batchingReminder, compactNoteOrPlain, preWarn, scopeReminder } from "./tool-engine-step-reminders.js";
import { finalizeStep } from "./tool-engine-step-seal.js";

/** Values of the enclosing stream call that the prepareStep closure reads. */
export interface PrepareStepContext {
  deps: MessageProcessorDeps;
  signal: ToolEngineArgs["signal"];
  userMessage: ToolEngineArgs["userMessage"];
  isChitchat: ToolEngineArgs["isChitchat"];
  _stepCeiling: ToolEngineArgs["_stepCeiling"];
  _naturalCeiling: ToolEngineArgs["_naturalCeiling"];
  _ceilingTaskType: ToolEngineArgs["_ceilingTaskType"];
  _ceilingSize: ToolEngineArgs["_ceilingSize"];
  _ceilingSessionId: string;
  taskContext: TaskContext;
  steerEnabled: boolean;
  tools: ToolSet;
  READ_ONLY_TOOLS: Set<string>;
  turnCaps: ProviderCapabilities;
  systemForModel: unknown;
  capturePromptBreakdown: (messages: readonly ModelMessage[], stepNumber?: number) => void;
  topLevelCompactThreshold: number;
  topLevelCompactKeepLast: number;
  topLevelCompactTailBudget: number;
  compactHysteresis: number;
  stickyAnnotations: StickyAnnotations;
  requestHistory: RequestHistory | undefined;
  historyScope: string;
  historyReplay: HistoryReplay | undefined;
}

/** Builds the stream call's `prepareStep`. */
export function createPrepareStep(
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: PrepareStepContext,
): PrepareStepFunction<ToolSet> {
  const { deps, taskContext, turnCaps, stickyAnnotations, requestHistory, historyReplay } = cx;
  return async ({ stepNumber: sn, messages: stepMessages }) => {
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
    const withSteers = (r: { messages?: typeof stepMessages }): { messages?: typeof stepMessages } =>
      finalizeStep(turn, attempt, cx, { sn, stepMessages, mirrorNote: _mirrorNote }, r);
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
    // A replay may omit entire old tool pairs. Once explicitly pinned,
    // keep the restored prefix for this turn; the compactor's history
    // slice runs before its per-result KEEP filtering and could drop
    // that restored pair again (cross-turn-request-history: old-0).
    if (
      hasPreserve ||
      (stream.historyReplayRestored && (historyReplay?.savedChars ?? 0) > 0 && keepToolIds.length > 0)
    ) {
      return withSteers({ messages: stripped });
    }

    const s: StepCx = {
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
    return withSteers(
      compactStep(turn, stream, cx, s) ??
        preWarn(s, cx) ??
        batchingReminder(s, cx) ??
        scopeReminder(s, cx) ??
        compactNoteOrPlain(s),
    );
  };
}
