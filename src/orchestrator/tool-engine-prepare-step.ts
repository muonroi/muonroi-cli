// The top-level streamText `prepareStep` of one executeToolEngine stream call: the pipeline
// driver (attempt split, docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md).
// Per step: beginStep (tool-engine-step-view), then the FIRST stage that answers, in order —
// preserved (-step-view), compactStep (-step-compaction), preWarn, batchingReminder,
// scopeReminder, compactNoteOrPlain (-step-reminders) — and finalizeStep (-step-seal), which
// runs exactly once per step. `??` keeps the original short-circuit order: a stage (and its
// one-shot side effects) runs only when every earlier stage returned undefined.
// Must not import tool-engine.ts or message-processor.ts.
import type { ModelMessage, PrepareStepFunction, ToolSet } from "ai";
import type { ProviderCapabilities } from "../providers/capabilities.js";
import type { HistoryReplay, RequestHistory } from "./request-history.js";
import type { StickyAnnotations } from "./scope-reminder.js";
import type { TaskContext } from "./task-context.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import { compactStep } from "./tool-engine-step-compaction.js";
import { batchingReminder, compactNoteOrPlain, preWarn, scopeReminder } from "./tool-engine-step-reminders.js";
import { finalizeStep } from "./tool-engine-step-seal.js";
import { beginStep, preserved } from "./tool-engine-step-view.js";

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
  return async ({ stepNumber, messages }) => {
    const s = await beginStep(attempt, stream, cx, stepNumber, messages);
    return finalizeStep(
      turn,
      attempt,
      cx,
      s,
      preserved(s, stream, cx) ??
        compactStep(turn, stream, cx, s) ??
        preWarn(s, cx) ??
        batchingReminder(s, cx) ??
        scopeReminder(s, cx) ??
        compactNoteOrPlain(s),
    );
  };
}
