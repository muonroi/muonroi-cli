// worker-terminal-reply.ts — one job: decide what a drained worker call's terminal reply needs
// (an early budget/stall exit, a continuation, a synthesis) and assemble runStream's result.

import { logger } from "../utils/logger.js";
import { STALL_ERROR_MESSAGE } from "./stall-watchdog.js";
import { workerToolBudgetExhausted } from "./sub-agent-cap.js";
import type { WorkerCallEnv, WorkerCallState, WorkerRunResult } from "./worker-call-state.js";

export interface TerminalReplyPlan {
  reasoningOverflow: boolean;
  continuationRequired: boolean;
  stallReport: boolean;
  synthesisRequired: boolean;
}

/** The plain provider-stall failure: toast + activity line. */
export function stalledResult(env: WorkerCallEnv, st: WorkerCallState): WorkerRunResult {
  const { onActivity } = env;
  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent({ t: "event", kind: "toast", level: "error", text: STALL_ERROR_MESSAGE });
  } catch (toastErr) {
    logger.debug("orchestrator", "Worker stall toast emit failed", {
      error: toastErr instanceof Error ? toastErr.message : String(toastErr),
    });
  }
  onActivity?.(STALL_ERROR_MESSAGE);
  return {
    output: STALL_ERROR_MESSAGE,
    lastActivity: st.lastActivity,
    cancelled: false,
    assistantText: st.assistantText,
    stalled: true,
  };
}

/** Exits right after the drain: tool budget exhausted, or a stall before any tool work. */
export function workerDrainExit(env: WorkerCallEnv, st: WorkerCallState): WorkerRunResult | undefined {
  const { prepared, childRuntime, subCallId, signal } = env;
  if (workerToolBudgetExhausted(prepared.subAgentCapState)) {
    const output = "budget_exhausted: Worker stopped after repeated tool-output budget refusals.";
    logger.file("warn", "orchestrator", output, { callId: subCallId, toolCallCount: st.toolCallCount });
    return {
      output,
      lastActivity: st.lastActivity,
      cancelled: false,
      assistantText: st.assistantText,
      budgetExhausted: true,
    };
  }

  if (st.stallTriggered) {
    logger.file("warn", "orchestrator", "Worker provider stall", {
      model: childRuntime.modelId,
      callId: subCallId,
      artifactJobPath: prepared.request.artifactJobPath,
      toolCallCount: st.toolCallCount,
      lastActivity: st.lastActivity,
    });
    // Nothing done yet: the plain stall failure is the whole truth.
    if (st.toolCallCount === 0 || signal?.aborted) return stalledResult(env, st);
  }
  return undefined;
}

export function planTerminalReply(env: WorkerCallEnv, st: WorkerCallState): TerminalReplyPlan {
  const { prepared, childRuntime, subCallId, configuredOutputTokens, childOutputBudget, reservedOutputTokens } = env;
  // Forced final synthesis. When the loop ends on a tool-call / step-ceiling
  // cut (finishReason="tool-calls"), the model never got a turn to write its
  // findings, so assistantText is empty and the parent would receive the
  // useless "Task completed. Last action: <tool>" fallback — then redo the
  // work itself, defeating the whole point of delegation (live root cause:
  // grok-build-0.1 emitted 277 reasoning-deltas + 19 tool-calls but ZERO
  // text-deltas across the 10-step ceiling). Give the sub exactly ONE
  // tool-free turn to synthesize what it already gathered. Tools are removed
  // so finishReason cannot be "tool-calls" again — the model MUST emit text.
  // Only the final SDK step can supply a terminal report. Earlier narration
  // ("I will apply the edits") is progress, even if the provider then stops
  // with an empty text step.
  //
  // finishReason=length splits in two (TCIS run, 2026-11-02..04):
  // - text was flowing (keen-blue-lynx: 53141 chars cut mid-JSON) → give the
  //   worker bounded CONTINUATION turns and append them;
  // - NO text and NO tool call (calm-copper-otter, clever-blue-falcon,
  //   lively-violet-panda, gentle-copper-fox) → the whole output budget went to
  //   reasoning; re-ask for the report with reasoning minimized.
  // A provider stall after real tool work asks for a report of the completed
  // work; the result stays labelled incomplete (it is not the finished task).
  const lengthCut = st.finalFinishReason === "length";
  const reasoningOverflow = lengthCut && !st.terminalStepText.trim() && !st.terminalStepHadTools;
  const continuationRequired = lengthCut && !reasoningOverflow && st.terminalStepText.trim().length > 0;
  const stallReport = st.stallTriggered;
  const synthesisRequired =
    stallReport ||
    reasoningOverflow ||
    (!lengthCut && (!st.terminalStepText.trim() || st.terminalStepHadTools || st.finalFinishReason === "tool-calls"));
  logger.file("info", "orchestrator", "Worker terminal reply boundary", {
    agent: prepared.agentKey,
    model: childRuntime.modelId,
    callId: subCallId,
    artifactJobPath: prepared.request.artifactJobPath,
    finishReason: st.finalFinishReason ?? "unknown",
    terminalStepTextChars: st.terminalStepText.length,
    terminalStepHadTools: st.terminalStepHadTools,
    totalTextChars: st.assistantText.length,
    toolCallCount: st.toolCallCount,
    synthesisRequired,
    followUp: stallReport
      ? "stall-report"
      : reasoningOverflow
        ? "reasoning-overflow"
        : continuationRequired
          ? "length-continuation"
          : synthesisRequired
            ? "synthesis"
            : "none",
    stalled: st.stallTriggered,
    configuredOutputTokens,
    effectiveMaxOutputTokens: childOutputBudget.maxOutputTokens ?? null,
    reservedOutputTokens,
    outputParameterOmitted: childOutputBudget.maxOutputTokens === undefined,
  });
  return { reasoningOverflow, continuationRequired, stallReport, synthesisRequired };
}

export function assembleWorkerResult(
  env: WorkerCallEnv,
  st: WorkerCallState,
  plan: Pick<TerminalReplyPlan, "synthesisRequired" | "stallReport">,
): WorkerRunResult {
  const { configuredOutputTokens, childOutputBudget } = env;
  const { synthesisRequired, stallReport } = plan;
  const recovered = synthesisRequired ? st.synthesizedText.trim() : st.terminalStepText.trim();
  const incomplete = stallReport
    ? `worker_incomplete: provider stalled after ${st.toolCallCount} tool calls; the worker's own report of completed work follows (unverified, task not finished)`
    : st.finalFinishReason === "length"
      ? `worker_incomplete: final answer reached the output limit; configuredOutputTokens=${configuredOutputTokens}, effectiveMaxOutputTokens=${childOutputBudget.maxOutputTokens ?? "provider-default"}, terminalTextChars=${recovered.length}, observedToolCalls=${st.toolCallCount}`
      : !recovered
        ? "worker_incomplete: no final answer was produced"
        : /^\/compact(?:\s|$)/.test(recovered)
          ? "worker_incomplete: worker requested context continuation; no continuation was executed"
          : undefined;
  const output = incomplete
    ? `${incomplete}\n${recovered || st.assistantText.trim() || `Last action: ${st.lastActivity}`}`
    : recovered;
  return {
    output,
    lastActivity: st.lastActivity,
    cancelled: false,
    assistantText: recovered,
    ...(incomplete ? { incomplete } : {}),
  };
}
