// Start the main-turn streamText call of one stream attempt (attempt split,
// docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md): the stream_start
// telemetry row, the turn-progress ping, the provider watchdog, the per-turn LLM-call cap,
// the streamText request itself (prepareStep, stopWhen, params) and its step callbacks.
// createStepCallbacks closes over THIS attempt's providerSignal / _ceilingSessionId /
// providerOpts, so a stale stream's callbacks keep writing their own attempt. The abort
// guards in onStepFinish / onFinish are kept exactly; experimental_onStepStart stays
// unguarded (bug 4 in the plan). Moved verbatim from runStreamAttempt.
// Must not import tool-engine.ts or message-processor.ts.
import type { ModelMessage, StreamTextOnFinishCallback, StreamTextOnStepFinishCallback, ToolSet } from "ai";
import { stepCountIs, streamText } from "ai";
import { breadcrumb } from "../council/crash-breadcrumb.js";
import type { ProviderCapabilities } from "../providers/capabilities.js";
import { type resolveMaxOutputTokensParam, resolveTemperatureParam } from "../providers/runtime.js";
import { logInteraction } from "../storage/index.js";
import { persistSessionExperience } from "../storage/session-experience-store.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import { MAX_LLM_CALLS_PER_TURN } from "./prompts";
import { extractProviderOptionsShape } from "./provider-options-shape.js";
import { repairToolCallHook } from "./repair-tool-call.js";
import { recordAssistantBurst } from "./repetition-detector.js";
import { getSessionExperienceCounts } from "./session-experience.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import { createPrepareStep, type PrepareStepContext } from "./tool-engine-prepare-step.js";
import type { assembleRequestSystem, buildRequestProviderOptions } from "./tool-engine-request.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import type { createDynamicStopWhen } from "./tool-engine-stop-when.js";
import { logTelemetryFailure } from "./tool-engine-support.js";
import { armProviderWatchdog } from "./tool-engine-watchdog.js";
import { getStepNumber, getUsage } from "./tool-utils";
import { pingTurnProgress } from "./turn-progress.js";

type RequestProviderOptions = ReturnType<typeof buildRequestProviderOptions>["providerOpts"];

/** Records the stream_start interaction row (tool availability + toolChoice at the call site). */
export function logStreamStart(
  turn: TurnState,
  cx: {
    args: ToolEngineArgs;
    tools: ToolSet;
    _finalToolChoice: "auto" | "none" | undefined;
    turnCaps: ProviderCapabilities;
    _topMessagesForCall: ModelMessage[];
  },
): void {
  const { args, tools, _finalToolChoice, turnCaps, _topMessagesForCall } = cx;
  const { deps, turnModelId, turnStartMs, _hasResponseTools } = args;
  // BUG-C telemetry — record tool availability + toolChoice at the
  // call site so future regressions show up in telemetry not in TUI.
  try {
    const _toolNamesAtCall = Object.keys(tools as Record<string, unknown>);
    logInteraction(deps.session?.id ?? "no-session", "stream_start", {
      model: turnModelId,
      data: {
        toolCount: _toolNamesAtCall.length,
        hasBash: _toolNamesAtCall.includes("bash"),
        toolNames: _toolNamesAtCall.slice(0, 25),
        toolChoice: _finalToolChoice ?? "undefined",
        // How long the turn spent getting HERE. Nothing between the
        // write-ahead and this point was timed, so when session
        // 1096fc59144c showed 97s of wall clock with zero LLM calls logged
        // in the gap, the cause was simply unattributable — MCP acquire and
        // the FLOW assessor were both ruled out afterwards by elimination,
        // not by measurement. On attempt 1 this is the pre-stream setup
        // cost; on a retry it is cumulative (setup + earlier attempts +
        // backoff), which is exactly the number the turn watchdog races.
        msSinceTurnStart: Date.now() - turnStartMs,
        hasResponseTools: _hasResponseTools,
        supportsClientTools: turnCaps.supportsClientTools(turn.runtime.modelInfo),
        priorTurnHadTools: (_topMessagesForCall as Array<{ role?: string }>).some((m) => m?.role === "tool"),
      },
    });
  } catch (err) {
    // Intentional ignore: telemetry must never break the turn; logged at debug.
    logTelemetryFailure("stream_start", err);
  }
}

/** Values of the stream attempt the main streamText call reads. */
export interface MainStreamContext
  extends Omit<
    PrepareStepContext,
    | "deps"
    | "signal"
    | "userMessage"
    | "isChitchat"
    | "_stepCeiling"
    | "_naturalCeiling"
    | "_ceilingTaskType"
    | "_ceilingSize"
  > {
  /** The turn's args: deps, signal, prompt, ceiling inputs and turn start are read from here. */
  args: ToolEngineArgs;
  systemForModel: ReturnType<typeof assembleRequestSystem>["systemForModel"];
  _topCallId: string;
  _topMessagesForCall: ModelMessage[];
  _finalToolChoice: "auto" | "none" | undefined;
  dynamicStopWhen: ReturnType<typeof createDynamicStopWhen>["dynamicStopWhen"];
  turnMaxOutputTokensParam: ReturnType<typeof resolveMaxOutputTokensParam>;
  providerOpts: RequestProviderOptions;
}

/**
 * Pings turn progress, arms the provider watchdog, enforces the per-turn LLM-call cap
 * (`done` after yielding the error) and starts streamText.
 */
export function* startMainStream(
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: MainStreamContext,
): Generator<
  StreamChunk,
  | { kind: "done" }
  | {
      kind: "started";
      result: ReturnType<typeof streamText<ToolSet>>;
      stall: ReturnType<typeof armProviderWatchdog>["stall"];
      providerSignal: AbortSignal;
    },
  unknown
> {
  const {
    args,
    _ceilingSessionId,
    taskContext,
    steerEnabled,
    tools,
    READ_ONLY_TOOLS,
    turnCaps,
    systemForModel,
    capturePromptBreakdown,
    topLevelCompactThreshold,
    topLevelCompactKeepLast,
    topLevelCompactTailBudget,
    compactHysteresis,
    stickyAnnotations,
    requestHistory,
    historyScope,
    historyReplay,
    _topCallId,
    _topMessagesForCall,
    _finalToolChoice,
    dynamicStopWhen,
    turnMaxOutputTokensParam,
    providerOpts,
  } = cx;
  const {
    deps,
    signal,
    userMessage,
    isChitchat,
    _stepCeiling,
    _naturalCeiling,
    _ceilingTaskType,
    _ceilingSize,
    turnStartMs,
  } = args;
  // Forward progress for the TOP-LEVEL turn watchdog (not the stall guard
  // below): a request is going out to the provider right now. Without this
  // the turn's single idle budget covers pre-stream setup + every retry
  // backoff + time-to-first-byte at once, so a provider that is merely slow
  // to first byte is killed as "hung" — z.ai/glm-4.7 TTFT is 10.6-11.4s and
  // two 5xx retries burned 80s of the 120s before the third attempt even
  // started (session 1096fc59144c). One ping buys one more idle window; a
  // setup phase that issues no request at all still fires. See
  // turn-progress.ts.
  // Matching `.end` for the coarse "pre-stream.toolEngine" breadcrumb
  // opened at executeToolEngine's entry — everything above this line on
  // attempt 1 is tool-engine's own pre-stream setup.
  breadcrumb("pre-stream.toolEngine.end", {
    sessionId: deps.session?.id,
    msSinceTurnStart: Date.now() - turnStartMs,
  });
  pingTurnProgress();
  const { stall, providerSignal } = armProviderWatchdog(turn, attempt, { deps, signal, _topCallId });
  // F3c — hard-cap LLM calls per turn before this streamText()
  if (++turn.llmCallsThisTurn > MAX_LLM_CALLS_PER_TURN) {
    stall.dispose();
    yield {
      type: "error",
      content: `Turn aborted: reached the limit of ${MAX_LLM_CALLS_PER_TURN} LLM calls for this message. Try a narrower request or break your task into smaller steps.`,
      isAuthError: false,
    };
    yield { type: "done" };
    return { kind: "done" };
  }
  breadcrumb("mainStream.provider.start", {
    sessionId: deps.session?.id,
    callId: _topCallId,
    model: turn.runtime.modelId,
  });
  // The per-turn budget is a VISIBLE-output number. On a reasoning model
  // the thinking block shares `max_tokens` and is emitted first, so the
  // bare taskType budget (4_096 for analyze/conversational) let thinking
  // eat most of it and cut long answers mid-sentence with
  // finishReason "length" (live: a StepFun reasoning model's long report
  // ended at "…vẫn 429 sau 2.6–"). resolveMaxOutputTokensParam widens a
  // reasoning model to its catalog-declared ceiling and also owns the
  // OAuth/capability drop rule — same helper every council call uses.
  const result = streamText({
    model: turn.runtime.model,
    system: systemForModel,
    messages: _topMessagesForCall,
    tools,
    toolChoice: _finalToolChoice,
    stopWhen: turn.stepRouterPhase === "phase1" ? stepCountIs(1) : dynamicStopWhen,
    maxRetries: 0,
    abortSignal: providerSignal,
    // Repair malformed tool-call JSON args before they bubble up as
    // InvalidToolInputError → tool-error → repetition-detector abort.
    // Conservative: only fixes the two observed Qwen-style defects.
    // See src/orchestrator/tool-args-repair.ts for the transforms.
    experimental_repairToolCall: repairToolCallHook,
    prepareStep: createPrepareStep(turn, attempt, stream, {
      deps,
      signal,
      userMessage,
      isChitchat,
      _stepCeiling,
      _naturalCeiling,
      _ceilingTaskType,
      _ceilingSize,
      _ceilingSessionId,
      taskContext,
      steerEnabled,
      tools,
      READ_ONLY_TOOLS,
      turnCaps,
      systemForModel,
      capturePromptBreakdown,
      topLevelCompactThreshold,
      topLevelCompactKeepLast,
      topLevelCompactTailBudget,
      compactHysteresis,
      stickyAnnotations,
      requestHistory,
      historyScope,
      historyReplay,
    }),
    ...resolveTemperatureParam(turn.runtime, 0.7),
    ...turnMaxOutputTokensParam,
    ...(Object.keys(providerOpts).length > 0 ? { providerOptions: providerOpts } : {}),
    ...createStepCallbacks(turn, attempt, stream, {
      deps,
      tools,
      providerSignal,
      providerOpts,
      _ceilingSessionId,
      _topCallId,
    }),
  });
  return { kind: "started", result, stall, providerSignal };
}

/** The streamText step callbacks of ONE attempt (its own providerSignal, ceiling session, providerOpts). */
export function createStepCallbacks(
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: {
    deps: MessageProcessorDeps;
    tools: ToolSet;
    providerSignal: AbortSignal;
    providerOpts: RequestProviderOptions;
    _ceilingSessionId: string;
    _topCallId: string;
  },
): {
  experimental_onStepStart: (event: unknown) => void;
  onStepFinish: StreamTextOnStepFinishCallback<ToolSet>;
  onFinish: StreamTextOnFinishCallback<ToolSet>;
} {
  const { deps, tools, providerSignal, providerOpts, _ceilingSessionId, _topCallId } = cx;
  return {
    experimental_onStepStart: (event: unknown) => {
      turn.remainingMainSteps--;
      attempt.stepNumber = getStepNumber(event, attempt.stepNumber + 1);
    },
    onStepFinish: (event) => {
      if (providerSignal.aborted) return;
      if (
        deps.executionRole === "orchestrator" &&
        event.content.some(
          (part) =>
            part.type === "tool-result" && part.toolName.startsWith("flow_") && Object.hasOwn(tools, part.toolName),
        )
      )
        attempt.currentTurnFlowUsed = true;
      attempt.completedStepMessages = event.response.messages as ModelMessage[];
      const currentStep = getStepNumber(event, Math.max(attempt.stepNumber, 0));
      attempt.stepNumber = Math.max(attempt.stepNumber, currentStep);
      const stepUsage = getUsage(event);

      // Background-job completions are NOT consumed here. prepareStep feeds
      // the model the stream's own step messages, never deps.messages, so a
      // notice claimed mid-turn was invisible to this turn AND marked
      // delivered — the UI then had nothing to wake the agent with after
      // the turn ended. The notice stays queued until the turn ends, and
      // the UI's idle wake (or the next turn's pre-stream consume) delivers it.
      // Realtime status bar update per step
      if (stepUsage.inputTokens || stepUsage.outputTokens) {
        // O1 — thread THIS turn's providerOptions shape per step so every
        // step event records it (not just step 1) and an interleaved task
        // can't overwrite it. Mirrors the gate used for the call itself.
        deps.recordUsage(
          stepUsage,
          "message",
          turn.runtime.modelId,
          Object.keys(providerOpts).length > 0 ? extractProviderOptionsShape(providerOpts) : null,
        );
      }
      // Fix #8 — feed the assistant text emitted in this step into
      // the self-repetition detector. The slice covers everything
      // appended to `assistantText` since the previous step boundary;
      // a step with no text (pure tool call) records as empty, which
      // recordAssistantBurst treats as a no-op so the current run is
      // preserved across tool interludes.
      const _stepText = attempt.assistantText.slice(attempt._assistantTextAtLastStep);
      attempt._assistantTextAtLastStep = attempt.assistantText.length;
      recordAssistantBurst(_ceilingSessionId, _stepText);
    },
    onFinish: ({ finishReason }) => {
      if (providerSignal.aborted) return;
      stream._lastFinishReason = finishReason ?? null;
      // Task 2.6b — emit llm-done (agent-mode only).
      try {
        const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
          | { emitEvent: (e: unknown) => void }
          | undefined;
        _ar?.emitEvent({
          t: "event",
          kind: "llm-done",
          correlationId: _topCallId,
          totalChars: attempt.assistantText.length,
          finishReason: finishReason ?? "stop",
        });
      } catch (err) {
        logger.error("orchestrator", "failed to emit llm-done", { error: err });
      }
      deps.setCurrentCallId("");
      // Rec #1 persisted forensics: onFinish fires once per top-level turn,
      // so flush this session's cumulative experience counts here. Readers
      // take the latest row per session, so the last turn's row is the
      // session total. No-ops on missing id / all-zero. Fail-open.
      try {
        persistSessionExperience(deps.session?.id ?? null, getSessionExperienceCounts());
      } catch (err) {
        logger.error("orchestrator", "persistSessionExperience failed", { error: err });
      }
    },
  };
}
