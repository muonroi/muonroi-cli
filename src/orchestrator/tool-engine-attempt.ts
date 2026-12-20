// One stream attempt of executeToolEngine (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md): compaction, tool-set
// assembly, request assembly, the streamText call and its fullStream loop, the
// post-drain phases, the thrown-error path and the attempt's finally (watchdog
// dispose, MCP close), so the finally still runs before the next attempt.
// tool-engine.ts keeps the attempt loop:
//   while (true) { if ((yield* runStreamAttempt(...)).kind === "restart") continue; return; }
// Body moved verbatim: `continue streamAttempt` / `continue` -> `return { kind: "restart" }`,
// `return` -> `return { kind: "done" }`. The tool pipeline is composed in tool-engine.ts
// (`buildPipeline`, tool-pipeline-arg-guard pin) and called here per attempt.
// Must not import tool-engine.ts or message-processor.ts.

import type { ToolSet } from "ai";
import { type ModelMessage, stepCountIs, streamText } from "ai";
import { breadcrumb } from "../council/crash-breadcrumb.js";
import { takeNoAutoCompactionNotice } from "../providers/custom/context-notice.js";
import { captureToolSchemas } from "../providers/patch-zod-schema.js";
import { resolveMaxOutputTokensParam, resolveTemperatureParam } from "../providers/runtime.js";
import { wireDebug } from "../providers/wire-debug.js";
import { logInteraction } from "../storage/index.js";
import { persistSessionExperience } from "../storage/session-experience-store.js";
import { setLiveToolSet } from "../tools/registry.js";
import type { StreamChunk } from "../types/index";
import { isBackgroundAutoWakeEnabled } from "../utils/background-jobs.js";
import { setLoopBreadcrumb } from "../utils/event-loop-monitor.js";
import { abortableStream } from "../utils/llm-deadline.js";
import { isTuiActive, logger } from "../utils/logger.js";
import {
  effectiveCompactionWindowTokens,
  getTopLevelCompactHysteresis,
  getTopLevelCompactKeepLast,
  getTopLevelCompactTailBudgetChars,
  getTopLevelCompactThresholdChars,
} from "../utils/settings";
import type { createPlanReviewBudget } from "../workflow/review-budget.js";
import { relaxCompactionSettings } from "./compaction";
import { takeProposerStallNotice } from "./compaction-stall-notice.js";
import { ownedCompletionScope } from "./completion-scope.js";
import { isEndTurnAfterDispatchEnabled } from "./dispatch-only-turn.js";
import { createNoProgressGuard } from "./no-progress-guard.js";
import { filterExecutionTools } from "./orchestration-policy.js";
import { assertRequestFitsContext, createPromptMeasurer, recordPreparedRequest } from "./prompt-breakdown.js";
import { MAX_LLM_CALLS_PER_TURN } from "./prompts";
import { extractProviderOptionsShape } from "./provider-options-shape.js";
import { repairToolCallHook } from "./repair-tool-call.js";
import { recordAssistantBurst } from "./repetition-detector.js";
import { StickyAnnotations } from "./scope-reminder.js";
import { getSessionExperienceCounts } from "./session-experience.js";
import { STALL_ERROR_MESSAGE } from "./stall-watchdog.js";
import type { SubAgentCapState } from "./sub-agent-cap.js";
import { initCompactionHysteresisState } from "./subagent-compactor.js";
import type { TaskContext } from "./task-context.js";
import { projectTaskContext } from "./task-context.js";
import type { ToolEngineArgs } from "./tool-engine-deps.js";
import { runAttemptEpilogue } from "./tool-engine-epilogue.js";
import { type FinalizeContext, finalizeResponse } from "./tool-engine-finalize.js";
import { runPostDrainTransitions } from "./tool-engine-post-drain.js";
import { createPrepareStep } from "./tool-engine-prepare-step.js";
import { handleAttemptError } from "./tool-engine-recovery.js";
import { assembleRequestMessages, assembleRequestSystem, buildRequestProviderOptions } from "./tool-engine-request.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import { createDynamicStopWhen, createLoopCapAsk } from "./tool-engine-stop-when.js";
import { handleStreamPart, type StreamPartContext } from "./tool-engine-stream-parts.js";
import { logTelemetryFailure } from "./tool-engine-support.js";
import { assembleRawToolSet, wrapToolExecutions } from "./tool-engine-tools.js";
import { resolveTurnMaxOutputTokens } from "./tool-engine-turn-setup.js";
import { armProviderWatchdog, createPlanStallReprompt } from "./tool-engine-watchdog.js";
import { createToolLoopCapPredicate, resolveTurnStepLimits } from "./tool-loop-cap.js";
import { getStepNumber, getUsage } from "./tool-utils";
import { pingTurnProgress } from "./turn-progress.js";

/** How a stream attempt ended: `restart` re-enters the attempt loop, `done` ends the turn. */
export type AttemptOutcome = { kind: "done" } | { kind: "restart" };

/** Turn-scoped values every stream attempt reads (built once per executeToolEngine call). */
export interface AttemptContext {
  args: ToolEngineArgs;
  taskContext: TaskContext;
  planReviewBudget: ReturnType<typeof createPlanReviewBudget>;
  TOOL_LIMIT_AUTO_RECOVER_CAP: number;
  explicitLimitNotice: string;
  COUNCIL_MAX_CONVENES_PER_TURN: number;
  maxStallRetries: number;
  outputLimitContinuationCap: number;
  steerEnabled: boolean;
  councilConfigured: boolean;
  /** The turn's tool pipeline (composed in tool-engine.ts) over this attempt's raw tool set. */
  buildPipeline: (rawToolSet: ToolSet, contextWindow: number) => { tools: ToolSet; capState: SubAgentCapState };
}

/**
 * Runs one stream attempt of the turn. Every former `continue streamAttempt` / `continue`
 * returns `restart`; every former `return` returns `done`.
 */
export async function* runStreamAttempt(
  turn: TurnState,
  cx: AttemptContext,
): AsyncGenerator<StreamChunk, AttemptOutcome, unknown> {
  const {
    args,
    taskContext,
    planReviewBudget,
    TOOL_LIMIT_AUTO_RECOVER_CAP,
    explicitLimitNotice,
    COUNCIL_MAX_CONVENES_PER_TURN,
    maxStallRetries,
    outputLimitContinuationCap,
    steerEnabled,
    councilConfigured,
    buildPipeline,
  } = cx;
  const {
    deps,
    phase2Runtime,
    _debugSteps,
    _ceilingHit,
    userMessage,
    pilCtx,
    turnModelId,
    _stepCeiling,
    userModelMessage,
    userEnrichedMessage,
    signal,
    observer,
    taskHash,
    provider,
    system,
    routerStore,
    userWriteAheadSeq,
    MAX_STREAM_RETRIES,
    systemParts,
    toolTurnSystem,
    playwrightGuidance,
    _hasResponseTools,
    _pilResponseTools,
    MAX_AGENT_LOOP_DECISIONS,
    _naturalCeiling,
    _ceilingTaskType,
    _ceilingSize,
    MAX_TEXT_TOOL_RESTEER,
    turnStartMs,
    _debugOn,
    _debugTurnId,
    _pilEnrichmentDeltaSnapshot,
    isChitchat,
  } = args;
  if (turn.remainingMainSteps === 0) {
    yield { type: "content", content: explicitLimitNotice };
    yield { type: "done" };
    return { kind: "done" };
  }
  // SAMR Phase 2: switch to fast model for tool-execution steps
  if (turn.stepRouterPhase === "phase2" && phase2Runtime) {
    turn.runtime = phase2Runtime;
    turn.modelInfo = turn.runtime.modelInfo;
  }

  deps.setCompactedThisTurn(false);
  const attempt: AttemptState = {
    assistantText: "",
    // Count of stream parts received in THIS attempt. Stays 0 only when the
    // provider never sent a first byte → the safe-to-re-prompt stall case.
    chunksThisAttempt: 0,
    // Count of stream parts received since the last step boundary (reset in
    // prepareStep). Distinguishes a mid-loop dead socket (a single step's
    // request got zero bytes while every prior step completed) from a stall
    // that interrupted text mid-generation. See shouldContinueAfterMidLoopStall.
    chunksThisStep: 0,
    completedStepMessages: [],
    // SDK onStepFinish can precede consumption/persistence of fullStream tool-call chunks.
    // Only a completed result from an exposed native Flow tool establishes ownership here.
    currentTurnFlowUsed: false,
    // Tracks where `assistantText` was at the previous step boundary so
    // `onStepFinish` can compute the text emitted within the just-finished
    // step (input to the self-repetition detector).
    _assistantTextAtLastStep: 0,
    reasoningPreview: "",
    encryptedReasoningHidden: false,
    streamOk: false,
    retryEmptyFinal: false,
    // Call(s) recoverable from the markup the tool-markup guard suppressed in a text-only
    // synthesis (session 7f24048ad75d 04:04:24: a whole `task` call arrived as text).
    suppressedMarkupIntent: "",
    finalAnswerFailed: false,
    closeMcp: undefined,
    disposeProviderWatchdog: undefined,
    stepNumber: -1,
    activeToolCalls: [],
    ownedToolActivities: new Set<number>(),
    stallErrorMessage: STALL_ERROR_MESSAGE,
    toolActivityExpired: false,
    // Capped digest of tool outputs gathered this attempt — fuels the
    // best-effort answer rescue if the stream stalls mid-turn (see
    // stall-rescue.ts). Reset per attempt; only the most recent results win.
    turnToolResults: [],
    // SAMR: track whether Phase 1 produced tool calls
    phase1HadToolCalls: false,
    // A turn must surface exactly ONE final structured answer. Cheap
    // models sometimes emit the response tool MORE THAN ONCE in a single
    // step (session 9b1b39bf4dc6: grok emitted respond_general twice —
    // a 278-char "I must read the code" hedge, then the 3782-char real
    // answer — both in one step). Yielding each inline appends two
    // stacked structured_response blocks and shows the hedge first.
    // Instead we BUFFER the response-tool payloads and yield only the
    // most complete one (longest serialized data) after the stream
    // drains — robust to either ordering (hedge-then-answer or
    // answer-then-summary).
    _pendingStructuredResponse: null,
    _pendingStructuredResponseLen: -1,
  };
  // Same owned-scope facts the per-step completion guidance shows; context_load consults them
  // before accepting root_status="complete" (session 4edc02516a92 seq 680 claimed done; its plan dir has no VERIFY.md).
  taskContext.completionFacts = () =>
    ownedCompletionScope(deps.bash.getCwd(), deps.session?.id, deps.executionRole, attempt.currentTurnFlowUsed);
  // Host-measured deliverable requirements (commits the goal asked for, tracked files, fidelity probe).
  taskContext.deliverableRefusals = async () => (await deps.deliverableReport?.())?.refusals ?? [];
  const planStallReprompt = createPlanStallReprompt(turn, attempt, { deps, signal, maxStallRetries });

  try {
    const { getDatabase } = await import("../storage/db.js");
    const db = getDatabase();
    // Session-less turns throw here, as before deps were typed (known; stability backlog).
    const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(deps.session!.id) as
      | { parent_session_id: string | null }
      | undefined;
    const isSubSession = !!row?.parent_session_id;

    // A sub-session compacts against a 45K-token window regardless of the real
    // one — a budget, not a window guard. Inside `/ideal` the real window is
    // used (see effectiveCompactionWindowTokens); normal chat is unchanged.
    const contextWindow = effectiveCompactionWindowTokens(turn.modelInfo?.contextWindow || 0, isSubSession);

    const settings = turn.attemptedOverflowRecovery
      ? relaxCompactionSettings(deps.getCompactionSettings(contextWindow))
      : deps.getCompactionSettings(contextWindow);
    if (contextWindow) {
      await deps.compactForContext(provider, system, contextWindow, signal, settings, turn.attemptedOverflowRecovery);
      // Round 4 (G8 HIGH): `compactForContext`'s proposer call is bounded
      // and pings the turn watchdog now (compaction.ts), but a genuine
      // stall/timeout still falls back "gracefully" (no compaction this
      // turn) with no user-visible signal on its own — it's a plain
      // `async function`, not a generator, so it cannot yield a toast
      // itself. Surface it here instead of leaving the user to wonder
      // why the turn paused for a while with nothing on screen.
      const stallNotice = takeProposerStallNotice();
      if (stallNotice) {
        yield { type: "toast", toastLevel: "warn", content: stallNotice };
      }
    } else {
      // A custom model without a declared window is never compacted: say so once, or a long
      // session ends in the endpoint's context-overflow error with no hint why.
      const noWindowNotice = takeNoAutoCompactionNotice(turn.modelInfo);
      if (noWindowNotice) yield { type: "toast", toastLevel: "warn", content: noWindowNotice };
    }

    const assembledTools = yield* assembleRawToolSet(turn, attempt, {
      args,
      deps,
      userMessage,
      pilCtx,
      planReviewBudget,
      taskContext,
      signal,
      turnModelId,
      councilConfigured,
      isChitchat,
      _hasResponseTools,
      _pilResponseTools,
    });
    const { baseToolsRaw, turnCaps } = assembledTools;
    let rawToolSet: ToolSet = assembledTools.rawToolSet;

    // Publish the assembled set so `list_tools` / `describe_tool` can see the
    // MCP tools too. They close over createBuiltinTools' local object, which
    // is built before any MCP server connects and is REPLACED (not mutated)
    // by the spread merges above - so without this both answered as if no
    // mcp_* tool existed. See setLiveToolSet in src/tools/builtin-introspection.ts.
    rawToolSet = filterExecutionTools(rawToolSet, baseToolsRaw, deps.executionRole ?? "worker");
    setLiveToolSet(rawToolSet);
    const pipeline = buildPipeline(rawToolSet, contextWindow);
    // Expose the cap state so the reactive-delegation signal can read this
    // turn's cumulative tool load at turn end (see report at success exit).
    turn._topLevelCapState = pipeline.capState;
    const tools: ToolSet = pipeline.tools;

    const { READ_ONLY_TOOLS } = wrapToolExecutions(tools, attempt, { deps, signal, pilCtx });

    captureToolSchemas(tools);
    const stream: StreamCallState = {
      responseToolCalled: false,
      _responseToolEmitCount: 0,
      // Capture finishReason so we can surface "round cap hit" as a visible
      // toast — without this, the agent silently stops mid-flight when
      // stepCountIs(maxToolRounds) fires and the user sees the TUI freeze
      // (session 7dcf8fd7d6a4 hit exactly 100 rounds → looked like a crash).
      _lastFinishReason: null,
      // Output-limit handling decided once the stream drained (see the
      // `_finalMessages` assembly below); acted on after the turn is persisted.
      _outputLimitAction: "none",
      // F3b — track hard cap hit for visible toast after stream ends.
      _hardCapHit: false,
      hysteresisState: initCompactionHysteresisState(),
      // C3 — "ask before an automatic compaction" is a ONE-SHOT per turn.
      // Same scope as hysteresisState above (this block runs once per
      // streamText turn). Prior art for why this must be gated rather than
      // fired per step: the identity contract in subagent-compactor.ts, where
      // a no-op returning a fresh array made a note fire on every step.
      compactConsultAskedThisTurn: false,
      historyReplayRestored: false,
      _noProgressHit: false,
      // S1b (R30) — end the turn without the closing model call only when the
      // model asked for it (endTurn:true on a dispatch-only step; see
      // dispatch-only-turn.ts). Only where a finished job is guaranteed to
      // wake the agent again: orchestrator role, TUI running the auto-wake
      // poll, auto-wake on. Set by dynamicStopWhen, read by the F6 block.
      // `hasWakePoll` is the per-agent half of that guarantee (the TUI main
      // agent only); the same predicate gates the `endTurn` tool schema, so an
      // agent that cannot be woken never sees the flag.
      _dispatchEndTurn: null,
      _topTokenIndex: 0,
      observedStepNumber: -1,
    };

    const { providerOpts } = buildRequestProviderOptions(turn, { deps, pilCtx });

    // OpenAI api-key path: `store: true` is seeded by OpenAIStrategy
    // via factory.defaultProviderOptions (Phase 12.2-G4 migration).
    // OAuth backend (ChatGPT Codex) overrides with `store: false` via
    // the auth registry. Both flow through resolveModelRuntime →
    // runtime.providerOptions → buildTurnProviderOptions and arrive
    // here merged into providerOpts.openai.
    // The G1 maxOutputTokens drop is applied by resolveMaxOutputTokensParam
    // (which delegates to shouldDropParam) at the streamText call below.

    const { activeParts, _isClaudeModel, _nonClaudeDynamicTail, _willFoldDynamicTail, systemForModel } =
      assembleRequestSystem(turn, {
        args,
        deps,
        pilCtx,
        system,
        systemParts,
        toolTurnSystem,
        tools,
        userModelMessage,
      });

    const measurePrompt = await createPromptMeasurer(systemForModel, tools);
    const turnMaxOutputTokensParam = resolveMaxOutputTokensParam(turn.runtime, resolveTurnMaxOutputTokens(pilCtx));
    const capturePromptBreakdown = (messages: readonly ModelMessage[], stepNumber?: number) => {
      const measured = {
        ...measurePrompt(messages),
        ...activeParts.components,
        ...taskContext.measurements(messages, deps.executionRole),
        requestHistoryReusedChars: stream.historyReplayRestored ? 0 : (historyReplay?.savedChars ?? 0),
      };
      deps.setLastPromptBreakdown({
        ...measured,
        staticPrefixChars: activeParts.staticPrefix.length,
        dynamicSuffixChars: activeParts.dynamicSuffix.length,
        playwrightGuidanceChars: playwrightGuidance.length,
      });
      const contextWindow = turn.runtime.modelInfo?.contextWindow ?? 0;
      const blocked =
        contextWindow > 0 &&
        Number.isFinite(contextWindow) &&
        measured.estimatedInputTokens + Math.max(0, turnMaxOutputTokensParam.maxOutputTokens ?? 0) > contextWindow;
      if (stepNumber !== undefined || blocked)
        recordPreparedRequest(
          {
            sessionId: deps.session?.id,
            modelId: turn.runtime.modelId,
            callId: _topCallId,
            stepNumber: stepNumber ?? 0,
            requestPhase: stepNumber === undefined ? "preflight" : "step",
            contextWindowTokens: turn.runtime.modelInfo?.contextWindow ?? 0,
            reservedOutputTokens: turnMaxOutputTokensParam.maxOutputTokens,
            contextStage: taskContext.enabled ? taskContext.snapshot().stage : undefined,
            contextStageSource: taskContext.enabled ? taskContext.selectionSource : undefined,
          },
          { ...measured, contextBudgetBlocked: blocked ? 1 : 0 },
          measurePrompt.toolSchemas,
        );
      assertRequestFitsContext(
        measured.estimatedInputTokens,
        turn.runtime.modelInfo?.contextWindow ?? 0,
        turnMaxOutputTokensParam.maxOutputTokens,
      );
    };

    // Task 2.6a — assign a fresh correlation ID for this top-level streamText call.
    const _topCallId = crypto.randomUUID();
    deps.setCurrentCallId(_topCallId);
    // Phase B4: compact older tool_result parts before each top-level
    // step once cumulative message chars exceed the configured threshold.
    // The compactor preserves system + first user verbatim and keeps the
    // last N tool turns intact; older results are rewritten into short
    // stubs. Symmetric to the B3 sub-agent path; reuses the same module
    // with `label: "top-level"` so the stub text reflects which loop
    // elided the content.
    const topLevelCompactThreshold = getTopLevelCompactThresholdChars(contextWindow);
    const topLevelCompactKeepLast = getTopLevelCompactKeepLast(contextWindow);
    // O2 — byte budget for the verbatim tail; shrinks keepLast on read-heavy
    // turns that stay large at low fill (the 60-80k-per-call bucket).
    const topLevelCompactTailBudget = getTopLevelCompactTailBudgetChars(contextWindow);
    // O3 — compaction hysteresis state (per-turn; this scope runs once per
    // streamText turn). Once we compact, freeze the compacted prefix and
    // only append new messages until size grows past the hysteresis ceiling,
    // so the provider prompt-cache prefix stays byte-stable across steps
    // instead of breaking every step as the keepLast boundary slides.
    const compactHysteresis = getTopLevelCompactHysteresis();
    // Task 4b — per-step annotations appended into the last tool result
    // (mirror, completion scope, consult/pre-warning/compaction notes,
    // tool batching, scope reminder) are re-applied on every later step
    // of this streamText loop, so each request is the previous one plus a
    // new tail and the provider prompt-cache prefix keeps matching. The SDK
    // history (stepMessages) never carries them, and request-history
    // remembers the compacted history before any annotation.
    const stickyAnnotations = new StickyAnnotations();
    // Phase O1 — capture providerOptions SHAPE (types only) for forensics.
    deps.setLastProviderOptionsShape(
      Object.keys(providerOpts).length > 0 ? extractProviderOptionsShape(providerOpts) : null,
    );
    const { requestHistory, historyScope, historyReplay, _topMessagesForCall } = assembleRequestMessages(turn, {
      deps,
      userModelMessage,
      userEnrichedMessage,
      _isClaudeModel,
      _willFoldDynamicTail,
      _nonClaudeDynamicTail,
      systemForModel,
      providerOpts,
      tools,
      taskContext,
      turnCaps,
      topLevelCompactThreshold,
      topLevelCompactKeepLast,
      topLevelCompactTailBudget,
    });
    capturePromptBreakdown(
      isChitchat && !taskContext.working.active()
        ? _topMessagesForCall
        : projectTaskContext(_topMessagesForCall, taskContext, deps.executionRole),
    );
    // Closure-mutable cap for the tool-loop askcard rescue.
    // Phase 1 (SAMR) skips the dynamic cap (it's a single-step path).
    // Algorithm extracted to ./tool-loop-cap.ts so it can be unit-tested.
    // Normal chat: soft cap `maxToolRounds` + hard cap `hardMaxToolRounds`.
    // Inside an `/ideal` run both are Infinity (user decision: no limits) and
    // the turn instead stops when N consecutive steps only repeat calls this
    // loop already made with the same result (no-progress-guard.ts).
    const _stepLimits = resolveTurnStepLimits({
      maxToolRounds: Math.max(1, deps.maxToolRounds - turn.emptyFinalSpentSteps),
      hardMaxToolRounds: Math.max(1, deps.hardMaxToolRounds - turn.emptyFinalSpentSteps),
    });
    const _noProgress = _stepLimits.stopOnNoProgress ? createNoProgressGuard() : null;
    const _endTurnAfterDispatch =
      deps.executionRole === "orchestrator" &&
      deps.hasWakePoll === true &&
      isEndTurnAfterDispatchEnabled() &&
      isBackgroundAutoWakeEnabled() &&
      isTuiActive();
    const _baseDynamicStopWhen = createToolLoopCapPredicate({
      initialCap: _stepLimits.softCap,
      ask: createLoopCapAsk(turn, {
        deps,
        provider,
        system,
        signal,
        TOOL_LIMIT_AUTO_RECOVER_CAP,
        MAX_AGENT_LOOP_DECISIONS,
      }),
      // Phase 5 BUG-H — thread the resolved natural ceiling down so the
      // pattern askcard can pick a context-aware default action (continue
      // early in the run, stop once we're past 50% of the natural budget).
      naturalCeiling: _naturalCeiling,
    });
    const { _ceilingSessionId, dynamicStopWhen } = createDynamicStopWhen(turn, stream, {
      deps,
      tools,
      planReviewBudget,
      _baseDynamicStopWhen,
      _noProgress,
      _endTurnAfterDispatch,
      _stepLimits,
      _stepCeiling,
      _naturalCeiling,
      _ceilingTaskType,
      _ceilingSize,
    });
    // BUG-A fix — when this turn carries an empty tool set (the
    // chitchat optimization at line ~1107 drops all schemas), AI SDK
    // sends `tools:[], tool_choice:undefined` to the provider. DeepSeek
    // V4 Flash sees prior `tool_call`/`tool_result` parts still in the
    // messages history (the previous turn used 20 tools) and the
    // model stays in agent-mode — but with no schema to call, it
    // falls back to its NATIVE DSML markup syntax and emits that as
    // plain text. AI SDK does not parse the native format, so the
    // markup leaks straight to the TUI as garbage and the turn
    // produces no useful output. Setting `toolChoice:"none"` is the
    // canonical way to tell the model "you cannot call tools this
    // turn" so it emits text-only. Verified by stream_start telemetry
    // on sessions 002df4014cb4 (leak) + fc19b4daee20 (leak): both had
    // toolCount=0 + toolChoice=undefined on chitchat continuation.
    const _toolsAreEmpty = Object.keys(tools as Record<string, unknown>).length === 0;
    const _finalToolChoice: "auto" | "none" | undefined = _toolsAreEmpty
      ? "none"
      : _hasResponseTools && turnCaps.supportsClientTools(turn.runtime.modelInfo)
        ? "auto"
        : undefined;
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
    });

    const _wireProviderIdTop = turn.runtime.modelInfo?.provider ?? "unknown";
    const partCx: StreamPartContext = {
      deps,
      signal,
      observer,
      stall,
      tools,
      _topCallId,
      userModelMessage,
      userMessage,
      pilCtx,
      turnModelId,
      result,
      MAX_STREAM_RETRIES,
      maxStallRetries,
      planStallReprompt,
      _topMessagesForCall,
      systemForModel,
      providerOpts,
      userWriteAheadSeq,
    };
    for await (const part of abortableStream(result.fullStream, providerSignal, `provider stream ${_topCallId}`, {
      type: "abort",
    })) {
      // AI SDK emits start before doStream resolves; this is not a provider byte.
      const providerPart = part.type !== "start" && part.type !== "start-step" && part.type !== "abort";
      if (providerPart) {
        if (attempt.chunksThisAttempt === 0)
          breadcrumb("mainStream.firstProviderPart", {
            sessionId: deps.session?.id,
            callId: _topCallId,
            partType: part.type,
          });
        stall.pet();
      }
      // Breadcrumb the chunk type: if the loop blocks while draining the
      // stream, this says which part kind we were handling when it froze.
      setLoopBreadcrumb(`stream:${String(part.type ?? "unknown")}`);
      // Count only real content parts. The watchdog abort itself surfaces
      // as an "abort" part — counting it would defeat the TTFB-stall gate
      // (a frozen-before-first-byte stall yields ONLY the abort part).
      if (providerPart) {
        attempt.chunksThisAttempt++;
        attempt.chunksThisStep++;
      }
      // SDK can prepare the next request before its previous step tail is drained.
      if (part.type === "finish-step") attempt.chunksThisStep = 0;
      if (signal.aborted) {
        yield { type: "content", content: "\n\n[Cancelled]" };
        break;
      }

      if (wireDebug.enabled) {
        wireDebug.logChunk(_wireProviderIdTop, String(part.type ?? "unknown"), {
          hasText:
            typeof (part as { text?: string }).text === "string" ? (part as { text: string }).text.length : undefined,
          hasReasoning:
            typeof (part as unknown as { reasoning?: string }).reasoning === "string"
              ? (part as unknown as { reasoning: string }).reasoning.length
              : undefined,
        });
        if (part.type === "error") {
          wireDebug.logError(_wireProviderIdTop, (part as { error?: unknown }).error);
        }
      }

      // Terminal part of the ENTIRE multi-step turn (AI SDK v6 emits exactly
      // one `finish` after every step's `finish-step`; it carries the final
      // finishReason/totalUsage). onFinish has already run by now (usage
      // recorded + llm-done emitted, and result.response is resolved), so
      // there is nothing left to drain. Some providers — observed live:
      // xai/grok-composer-2.5-fast — emit `finish` but then never CLOSE the
      // fullStream async iterator, so `for await` would block on the next
      // `.next()` until the turn watchdog fires (up to MUONROI_TURN_IDLE_MS).
      // Breaking on `finish` finalizes the turn immediately instead. Safe:
      // `finish` is strictly last, so this can never truncate a multi-step
      // turn (per-step boundaries are `finish-step`, handled by fall-through).
      if (part.type === "finish") {
        break;
      }

      const outcome = yield* handleStreamPart(part, turn, attempt, stream, partCx);
      if (outcome.kind === "restart") return { kind: "restart" };
      if (outcome.kind === "end") return { kind: "done" };
    }
    stall.dispose(); // stream drained normally — stop the stall watchdog

    const drainCx: FinalizeContext = {
      ...partCx,
      COUNCIL_MAX_CONVENES_PER_TURN,
      explicitLimitNotice,
      _toolsAreEmpty,
      MAX_TEXT_TOOL_RESTEER,
      _stepLimits,
      outputLimitContinuationCap,
      isChitchat,
      taskContext,
      turnMaxOutputTokensParam,
      _ceilingHit,
      _hasResponseTools,
      taskHash,
      turnStartMs,
      routerStore,
      _debugOn,
      _debugTurnId,
      _debugSteps,
      _pilEnrichmentDeltaSnapshot,
      provider,
      system,
    };
    const transition = yield* runPostDrainTransitions(turn, attempt, stream, drainCx);
    if (transition.kind === "restart") return { kind: "restart" };
    if (transition.kind === "end") return { kind: "done" };

    const finalized = yield* finalizeResponse(turn, attempt, stream, drainCx);
    if (finalized.kind === "restart") return { kind: "restart" };

    const epilogue = yield* runAttemptEpilogue(turn, attempt, stream, drainCx);
    if (epilogue.kind === "restart") return { kind: "restart" };
    return { kind: "done" };
  } catch (err: unknown) {
    const failure = yield* handleAttemptError(err, turn, attempt, {
      deps,
      signal,
      observer,
      userModelMessage,
      pilCtx,
      taskHash,
      turnStartMs,
      routerStore,
      MAX_STREAM_RETRIES,
      planStallReprompt,
      userWriteAheadSeq,
      provider,
      system,
    });
    if (failure.kind === "restart") return { kind: "restart" };
    return { kind: "done" };
  } finally {
    attempt.disposeProviderWatchdog?.();
    await attempt.closeMcp?.().catch((err: unknown) => {
      // Best-effort cleanup: the attempt already ended; a failed MCP close must not mask its outcome.
      logger.debug("orchestrator", "attempt finally: MCP client close failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}
