// Seal one top-level prepareStep result (attempt split,
// docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md). `finalizeStep` runs
// exactly once on every prepareStep path: drain and graft queued steers, re-apply the
// step's sticky annotations and attach the mirror, project the task context and the
// completion scope, record + assert the prepared request, then fold mid-conversation
// system messages and add the prompt-cache markers. Moved verbatim from the `withSteers`
// closure of tool-engine-prepare-step.ts (split into injectSteers / annotateStep /
// sealRequest). Must not import tool-engine.ts or message-processor.ts.
import type { ModelMessage } from "ai";
import { logger } from "../utils/logger.js";
import { completionScopeGuidance, ownedCompletionScope } from "./completion-scope.js";
import type { StickyAnnotations } from "./scope-reminder.js";
import { planSteerInjection } from "./steer-inbox.js";
import { applyAnthropicPromptCaching } from "./subagent-compactor.js";
import { foldMidConversationSystemMessages } from "./system-message-fold.js";
import { projectTaskContext, type TaskContext } from "./task-context.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type { AttemptState, StepCx, TurnState } from "./tool-engine-state.js";

/** What one prepareStep path returns before it is sealed (and after). */
export type StepResult = { messages?: ModelMessage[] };

/** The step being sealed. */
type SealedStep = Pick<StepCx, "sn" | "stepMessages" | "mirrorNote">;

/** Values of the enclosing stream call the seal reads. */
export interface StepSealContext {
  deps: MessageProcessorDeps;
  signal: ToolEngineArgs["signal"];
  isChitchat: ToolEngineArgs["isChitchat"];
  taskContext: TaskContext;
  steerEnabled: boolean;
  stickyAnnotations: StickyAnnotations;
  capturePromptBreakdown: (messages: readonly ModelMessage[], stepNumber?: number) => void;
}

/** Runs once on every prepareStep path: inject steers, annotate, seal. */
export function finalizeStep(
  turn: TurnState,
  attempt: AttemptState,
  cx: StepSealContext,
  step: SealedStep,
  r: StepResult,
): StepResult {
  const baseRes = injectSteers(turn, cx, step, r);
  const scoped = annotateStep(attempt, cx, step, baseRes);
  return sealRequest(turn, cx, step, baseRes, scoped);
}

// --- Live-queue steering injection ---------------------------
// Drain the UI steer queue ONCE per prepareStep call (sn >= 1),
// accumulate into pendingSteers, and graft pendingSteers onto the
// messages this step returns. Dedup-by-content makes re-appending
// idempotent even if a stall-reprompt restart re-reads history.
/** Drains the UI steer queue (sn >= 1) and grafts every pending steer onto the step. */
function injectSteers(turn: TurnState, cx: StepSealContext, step: SealedStep, r: StepResult): StepResult {
  const { deps, signal, steerEnabled } = cx;
  const { sn, stepMessages } = step;
  // Guard the drain on !signal.aborted too: planSteerInjection
  // already refuses to inject on abort, but draining still CLEARS
  // the UI queue — so on a (programmatic) abort we must not drain,
  // or a queued-but-uninjected message is lost (spec §143).
  const _drained = sn >= 1 && steerEnabled && !signal.aborted ? (deps.drainSteerMessages?.() ?? []) : [];
  const _newSteers = planSteerInjection({
    drained: _drained,
    aborted: signal.aborted,
    enabled: steerEnabled,
  });
  if (_newSteers.length > 0) {
    turn.pendingSteers.push(..._newSteers);
    deps.appendMidTurnMessages?.(_newSteers);
    try {
      const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
        | { emitEvent: (e: unknown) => void }
        | undefined;
      _ar?.emitEvent({
        t: "event",
        kind: "steer-inject",
        count: _newSteers.length,
        atStep: sn,
        runId: deps.getActiveRunId() ?? "",
      });
    } catch (emitErr) {
      logger.error("orchestrator", "steer-inject telemetry failed", { error: emitErr });
    }
  }
  const baseRes = (() => {
    if (turn.pendingSteers.length === 0) return r;
    const _base = r.messages ?? stepMessages;
    const _existingContents = new Set(
      _base
        .filter((m) => m.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))),
    );
    const steersToAdd = turn.pendingSteers.filter((s) => {
      const sContent = typeof s.content === "string" ? s.content : JSON.stringify(s.content);
      return !_existingContents.has(sContent);
    });
    if (steersToAdd.length === 0) return r;
    const insertIdx = _base.length;
    return {
      ...r,
      messages: [..._base.slice(0, insertIdx), ...steersToAdd, ..._base.slice(insertIdx)] as typeof stepMessages,
    };
  })();
  return baseRes;
}

/** Re-applies sticky annotations, attaches the mirror, projects task context + completion scope. */
function annotateStep(
  attempt: AttemptState,
  cx: StepSealContext,
  step: SealedStep,
  baseRes: StepResult,
): ModelMessage[] {
  const { deps, isChitchat, taskContext, stickyAnnotations } = cx;
  const { sn, stepMessages, mirrorNote: _mirrorNote } = step;
  // Convergence mirror — a "you are here" note reflecting the
  // turn's own tool-call history so the model can spot when it is
  // circling the same concept without converging (session
  // d0fbdd730b08 burned 2M tokens on 5 angles of one bug). Agent-
  // first: this only OBSERVES + suggests ask_user/ee_query; it
  // never blocks. Computed once per step from the raw stepMessages.
  // Task 4b — re-append earlier steps' annotations before this
  // step's mirror/completion-scope attaches (idempotent: a site
  // that already reapplied + attached is left unchanged).
  if (baseRes.messages) baseRes.messages = stickyAnnotations.reapply(baseRes.messages);
  if (_mirrorNote && baseRes.messages) {
    baseRes.messages = stickyAnnotations.attach(baseRes.messages, _mirrorNote) as typeof stepMessages;
  }
  taskContext.alignCwd(deps.bash.getCwd());
  if (sn > 0) taskContext.observe(baseRes.messages ?? stepMessages);
  const _view = baseRes.messages ?? stickyAnnotations.reapply(stepMessages);
  const projected =
    isChitchat && !taskContext.working.active() ? _view : projectTaskContext(_view, taskContext, deps.executionRole);
  const completionScope = ownedCompletionScope(
    deps.bash.getCwd(),
    deps.session?.id,
    deps.executionRole,
    attempt.currentTurnFlowUsed,
  );
  const scoped = completionScope
    ? stickyAnnotations.attach(projected, completionScopeGuidance(completionScope))
    : projected;
  return scoped;
}

/** Records + asserts the prepared request, then folds system messages and adds cache markers. */
function sealRequest(
  turn: TurnState,
  cx: StepSealContext,
  step: SealedStep,
  baseRes: StepResult,
  scoped: ModelMessage[],
): StepResult {
  const { capturePromptBreakdown } = cx;
  const { sn, stepMessages } = step;
  capturePromptBreakdown(scoped, sn);
  // Fold + cache markers run LAST, after every attach*/project* step:
  // attachReminderToMessages falls back to pushing a fresh system
  // message when the tail is not a tool result (step 0, user-steer
  // tails), which re-creates the mid-conversation system message the
  // provider rejects. Also covers the `r.messages === undefined` path.
  const prepared = applyAnthropicPromptCaching(
    foldMidConversationSystemMessages(scoped),
    turn.runtime.modelId,
  ) as typeof stepMessages;
  return { ...baseRes, messages: prepared };
}
