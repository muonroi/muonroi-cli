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
import { breadcrumb } from "../council/crash-breadcrumb.js";
import { resolveMaxOutputTokensParam } from "../providers/runtime.js";
import { wireDebug } from "../providers/wire-debug.js";
import type { StreamChunk } from "../types/index";
import { setLoopBreadcrumb } from "../utils/event-loop-monitor.js";
import { abortableStream } from "../utils/llm-deadline.js";
import { logger } from "../utils/logger.js";
import {
  getTopLevelCompactHysteresis,
  getTopLevelCompactKeepLast,
  getTopLevelCompactTailBudgetChars,
  getTopLevelCompactThresholdChars,
} from "../utils/settings";
import type { createPlanReviewBudget } from "../workflow/review-budget.js";
import { ownedCompletionScope } from "./completion-scope.js";
import { createPromptMeasurer } from "./prompt-breakdown.js";
import { extractProviderOptionsShape } from "./provider-options-shape.js";
import { StickyAnnotations } from "./scope-reminder.js";
import type { SubAgentCapState } from "./sub-agent-cap.js";
import type { TaskContext } from "./task-context.js";
import { projectTaskContext } from "./task-context.js";
import { compactBeforeAttempt } from "./tool-engine-attempt-setup.js";
import type { ToolEngineArgs } from "./tool-engine-deps.js";
import { runAttemptEpilogue } from "./tool-engine-epilogue.js";
import { type FinalizeContext, finalizeResponse } from "./tool-engine-finalize.js";
import { runPostDrainTransitions } from "./tool-engine-post-drain.js";
import { createPromptCapture } from "./tool-engine-prompt-capture.js";
import { handleAttemptError } from "./tool-engine-recovery.js";
import {
  assembleRequestMessages,
  assembleRequestSystem,
  buildRequestProviderOptions,
  resolveToolChoice,
} from "./tool-engine-request.js";
import {
  type AttemptState,
  newAttemptState,
  newStreamCallState,
  type StreamCallState,
  type TurnState,
} from "./tool-engine-state.js";
import { buildAttemptStopPolicy } from "./tool-engine-stop-when.js";
import { logStreamStart, startMainStream } from "./tool-engine-stream-call.js";
import { handleStreamPart, type StreamPartContext } from "./tool-engine-stream-parts.js";
import { buildAttemptTools } from "./tool-engine-tools.js";
import { resolveTurnMaxOutputTokens } from "./tool-engine-turn-setup.js";
import { createPlanStallReprompt } from "./tool-engine-watchdog.js";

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
  const attempt: AttemptState = newAttemptState();
  // Same owned-scope facts the per-step completion guidance shows; context_load consults them
  // before accepting root_status="complete" (session 4edc02516a92 seq 680 claimed done; its plan dir has no VERIFY.md).
  taskContext.completionFacts = () =>
    ownedCompletionScope(deps.bash.getCwd(), deps.session?.id, deps.executionRole, attempt.currentTurnFlowUsed);
  // Host-measured deliverable requirements (commits the goal asked for, tracked files, fidelity probe).
  taskContext.deliverableRefusals = async () => (await deps.deliverableReport?.())?.refusals ?? [];
  const planStallReprompt = createPlanStallReprompt(turn, attempt, { deps, signal, maxStallRetries });

  try {
    const contextWindow = yield* compactBeforeAttempt(turn, { deps, provider, system, signal });

    const { tools, turnCaps, READ_ONLY_TOOLS } = yield* buildAttemptTools(turn, attempt, {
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
      buildPipeline,
      contextWindow,
    });
    const stream: StreamCallState = newStreamCallState();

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
    const capturePromptBreakdown = createPromptCapture(turn, stream, {
      deps,
      taskContext,
      measurePrompt,
      activeParts,
      playwrightGuidance,
      turnMaxOutputTokensParam,
      historyReplay,
      _topCallId,
    });
    capturePromptBreakdown(
      isChitchat && !taskContext.working.active()
        ? _topMessagesForCall
        : projectTaskContext(_topMessagesForCall, taskContext, deps.executionRole),
    );
    const { _stepLimits, _ceilingSessionId, dynamicStopWhen } = buildAttemptStopPolicy(turn, stream, {
      deps,
      provider,
      system,
      signal,
      tools,
      planReviewBudget,
      TOOL_LIMIT_AUTO_RECOVER_CAP,
      MAX_AGENT_LOOP_DECISIONS,
      _stepCeiling,
      _naturalCeiling,
      _ceilingTaskType,
      _ceilingSize,
    });
    const { _toolsAreEmpty, _finalToolChoice } = resolveToolChoice(turn, { tools, _hasResponseTools, turnCaps });
    logStreamStart(turn, {
      deps,
      tools,
      turnModelId,
      _finalToolChoice,
      turnStartMs,
      _hasResponseTools,
      turnCaps,
      _topMessagesForCall,
    });
    const started = yield* startMainStream(turn, attempt, stream, {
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
      turnStartMs,
      _topCallId,
      _topMessagesForCall,
      _finalToolChoice,
      dynamicStopWhen,
      turnMaxOutputTokensParam,
      providerOpts,
    });
    if (started.kind === "done") return { kind: "done" };
    const { result, stall, providerSignal } = started;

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
