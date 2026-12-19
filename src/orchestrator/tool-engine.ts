// MessageProcessor — extracted from orchestrator.ts as part of Phase 12.4.
//
// Owns the main streaming turn loop that lives in `Agent.processMessage`:
//   - Abort wiring (external AbortContext + per-turn AbortController)
//   - Trajectory + phase tracker observations on user_turn / abort
//   - PIL enrichment pipeline (layers 1/3/6 — fail-open with logging)
//   - ROUTE-11 per-turn model routing (decide + fallback to non-disabled
//     provider via CouncilManager)
//   - Vision proxy (history + current turn)
//   - Auto-council gate (PIL taskType + heavy tier + role count) — routes
//     into runCouncilV2 and re-enters processMessage with synthesis
//   - System prompt assembly (chitchat / playwright gating + PIL suffix +
//     model constraints)
//   - SAMR step-aware routing (phase1 reasoning → phase2 execution)
//   - Tool roundtrip loop:
//       - Compaction (relax on overflow recovery, B4 top-level prepareStep)
//       - Tool set assembly: builtin + MCP (smart filter for chitchat /
//         browser-vocab) + PIL response tools, all wrapped with top-level
//         cumulative cap (F1), cross-turn dedup (C3), read-path budget
//       - ProviderOptions composition (buildTurnProviderOptions +
//         taskTypeToReasoningEffort budget + thinkingType adaptive override
//         + O1 shape capture)
//       - streamText({...}) with prepareStep (top-level compactor +
//         capability sanitizeHistory), onStepStart/Finish, onFinish
//         (correlation cleanup)
//       - fullStream consumer (text-delta / reasoning-delta / tool-call
//         with EE PreToolUse intercept / tool-result with EE PostToolUse
//         and vision-bridge / tool-error / tool-approval-request /
//         error / abort)
//   - Write-ahead persistence (Phase A4 tool_calls, A5 message_seq)
//   - Context-overflow recovery + transient retry with exponential backoff
//   - Post-turn compact + Stop / StopFailure hooks
//   - Debug pipeline trace
//
// Zero behavioral changes — every method body mirrors the original
// `processMessage` (see commit history). The DI surface (`MessageProcessorDeps`)
// is the minimum proxy onto Agent state needed to reach back into Agent
// without holding a circular reference. Public `Agent.processMessage`
// signature is unchanged and continues to be the entrypoint; internally it
// constructs a `MessageProcessor` per call.
//
// Cost-leak code paths preserved here:
//   - F1 (top-level cumulative cap)         — wrapToolSetWithCap (top-level)
//   - F1 (openai.promptCacheKey)            — buildTurnProviderOptions
//   - G1 (OAuth `maxOutputTokens` drop)     — resolveMaxOutputTokensParam → shouldDropParam
//   - B4 (top-level prepareStep compaction) — compactSubAgentMessages
//   - C3 (cross-turn dedup wrap)            — wrapToolSetWithDedup
//   - A4 (tool_call write-ahead)            — persistToolCallWriteAhead
//   - A5 (message_seq write-ahead)          — persistMessageWriteAhead
//   - O1 (providerOptions shape forensics)  — extractProviderOptionsShape
//   - reasoning-strip (provider quirk)       — turnCaps.sanitizeHistory

import type { ToolSet } from "ai";
import { breadcrumb } from "../council/crash-breadcrumb.js";
import { getEffectiveCouncilRoleCount } from "../council/leader.js";
import { getCachedAuthToken, getCachedServerBaseUrl } from "../ee/auth.js";
import { routeModel } from "../ee/bridge.js";
import { getMistakeDetector } from "../ee/mistake-detector.js";
import { fireAndForgetPhaseOutcome } from "../ee/phase-outcome.js";
import * as phaseTracker from "../ee/phase-tracker.js";
import { buildScope as buildScopeForVeto } from "../ee/scope.js";
import { fireTrajectoryEvent } from "../ee/session-trajectory.js";
import { getTenantId as getTenantIdForVeto } from "../ee/tenant.js";
import type { SessionStartHookInput, UserPromptSubmitHookInput } from "../hooks/types";
import type { DiscoveryInteractionHandler } from "../pil/discovery-types.js";
import { applyPilSuffix, getResponseToolSet, runPipeline } from "../pil/index.js";
import { isContinuationPhrase } from "../pil/layer1-intent.js";
import { loadKeyForProvider } from "../providers/keychain.js";
import { getVisionGuidanceForTextOnly } from "../providers/mcp-vision-bridge.js";
import { detectProviderForModel, type ResolvedModelRuntime } from "../providers/runtime.js";
import { needsVisionProxy, proxyVision } from "../providers/vision-proxy.js";
import { decideStepRouting, eeSamrGuidance, getStepRouterConfig } from "../router/step-router.js";
import { routerStore } from "../router/store.js";
import { isDebugEnabled, type PipelineStep } from "../state/turn-trace.js";
import { persistMessageWriteAhead, persistToolCallWriteAhead } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { appendDecisionLog } from "../usage/decision-log.js";
import { logger } from "../utils/logger.js";
import {
  getAutoCouncilMinRoles,
  getProviderStallRetries,
  getSteerInjectionEnabled,
  getTopLevelToolBudgetChars,
  isAutoCouncilEnabled,
  isProviderDisabled,
  loadValidSubAgents,
} from "../utils/settings";
import { createPlanReviewBudget } from "../workflow/review-budget.js";
import { ownedFlowTaskStage } from "./completion-scope.js";
import type { CrossTurnDedup } from "./cross-turn-dedup.js";
import { wrapToolSetWithDedup } from "./cross-turn-dedup.js";
import { getOutputLimitContinuationCap } from "./output-limit-continuation.js";
import { applyModelConstraints, buildSystemPromptParts } from "./prompts";
import type { ReadPathBudget } from "./read-path-budget.js";
import { wrapToolSetWithReadBudget } from "./read-path-budget.js";
import { wrapToolSetWithRepeatRefusal } from "./repeat-failure-refusal.js";
import {
  getSessionLastTask,
  parseBudgetOverride,
  recordSessionLastTask,
  resetSessionStep,
  resolveCeiling,
} from "./scope-ceiling.js";
import type { SubAgentCapOptions, SubAgentCapState } from "./sub-agent-cap.js";
import { wrapToolSetWithCap } from "./sub-agent-cap.js";
import { TaskContext } from "./task-context.js";
import { type AttemptContext, runStreamAttempt } from "./tool-engine-attempt.js";
import type { ToolEngineArgs } from "./tool-engine-deps.js";
import type { TurnState } from "./tool-engine-state.js";
import { getToolLimitAutoRecoverCap } from "./tool-limit-auto-recover.js";

export { runConveneCouncil, runWorkflowReviewCouncil, spliceConveneToolResult } from "./tool-engine-council.js";
export type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
export { coalesceReadOnlyMessages, rewriteSafetyApprovedToolResults } from "./tool-engine-history.js";
export { resolveTurnMaxOutputTokens, SimpleMutex, selectRawToolSet } from "./tool-engine-turn-setup.js";

/**
 * MessageProcessor — extracted streaming turn loop.
 *
 * Lifecycle:
 *   const processor = new MessageProcessor(deps);
 *   yield* processor.run(userMessage, observer, images);
 *
 * Constructed per call (heap allocation is negligible against the streamText
 * cost), matching the StreamRunner / CouncilManager pattern.
 */

export interface TurnToolPipelineOptions {
  /** Cumulative-cap configuration. State is per-turn: a fresh budget each call. */
  capOptions: SubAgentCapOptions;
  /** Session-lifetime cross-turn output dedup, or null when disabled. */
  dedup: CrossTurnDedup | null;
  /** Per-path read budget, or null when disabled (the default). */
  readBudget: ReadPathBudget | null;
}

/**
 * The turn's tool-set pipeline, assembled in ONE place so the layering is a
 * thing a test can execute rather than a shape re-typed at each call site.
 *
 * Order, innermost first:
 *   registry tools (arg guard installed here, by `createBuiltinTools`)
 *     → cumulative cap        (trims / dedups / exhausts tool OUTPUT)
 *     → cross-turn dedup      (stubs repeated tool OUTPUT)
 *     → read-path budget      (pre-empts a re-read BEFORE it runs)
 *     → repeat refusal        (refuses an identical repeat of a failed call)
 *
 * The guard being innermost is what F3 turned on: every outer layer answers a
 * repeat with "you already have this result", which is a lie about a call that
 * never ran. Each wrapper therefore consults `isGuardRejectableCall` and passes
 * a guard-rejectable call straight through — see src/tools/arg-guard.ts. This
 * function exists so that property is pinned against the composition the engine
 * actually builds, not against a hand-rolled stack in a test.
 */
export function buildTurnToolPipeline(
  raw: ToolSet,
  opts: TurnToolPipelineOptions,
): { tools: ToolSet; capState: SubAgentCapState } {
  // Apply the cumulative cap once over the fully-assembled raw tool set.
  const cap = wrapToolSetWithCap(raw, opts.capOptions);
  // Phase C3: layer cross-turn dedup on top of the cap, then the C4 read budget.
  const tools = wrapToolSetWithRepeatRefusal(
    wrapToolSetWithReadBudget(wrapToolSetWithDedup(cap.tools, opts.dedup), opts.readBudget),
  );
  return { tools, capState: cap.state };
}

export async function* executeToolEngine(args: ToolEngineArgs): AsyncGenerator<StreamChunk, void, unknown> {
  const {
    deps,
    // A1: threaded from message-processor.ts's `run()` — true only when THIS
    // call created/owns `deps`'s AbortController. A nested call (e.g. sprint-
    // runner Step 4b's completeness re-check) reuses the owner's controller
    // and must never null it out here — see the batchApi branch below.
    ownsController,
    userMessage,
    userModelMessage,
    userEnrichedMessage,
    signal,
    observer,
    provider,
    system,
    subagents,
  } = args;

  // Coarse pre-stream breadcrumb: everything from here to the matching
  // `.end` right before `pingTurnProgress()` below (MCP tool acquisition,
  // tool-set wrapping, system-prompt/providerOptions assembly, capability
  // sanitization) runs with no per-phase timing of its own — see the
  // `msSinceTurnStart` comment at the streamText call site. If the top-level
  // turn watchdog fires and the last breadcrumb is this `.start` with no
  // matching `.end`, the hang is somewhere in tool-engine's own setup rather
  // than in message-processor.ts's earlier pre-stream phases.
  breadcrumb("pre-stream.toolEngine.start", { sessionId: deps.session?.id });

  // Put all extracted code here:
  // Auto-recover budget for "cap" (tool-round ceiling) halts: compact
  // the history and keep going instead of stopping and asking the user
  // to /compact. Turn-scoped (not per-stream-attempt) so a stream-error
  // retry or stall reprompt (`continue streamAttempt`) cannot reset the
  // counter and exceed the intended cap of auto-compactions per turn
  // (default 6, env MUONROI_TOOL_LIMIT_AUTO_RECOVER_CAP).
  const taskContext = new TaskContext(
    deps.session?.id ?? crypto.randomUUID(),
    deps.bash.getCwd(),
    deps.messages,
    isContinuationPhrase(userMessage),
    ownedFlowTaskStage(deps.bash.getCwd(), deps.session?.id, deps.executionRole),
    isContinuationPhrase,
  );
  taskContext.contextProtection = deps.getContextProtection;
  await taskContext.refreshProtection();
  const turn: TurnState = {
    stepRouterPhase: args.stepRouterPhase,
    runtime: args.runtime,
    modelInfo: args.modelInfo,
    attemptedOverflowRecovery: args.attemptedOverflowRecovery,
    patternLoopForceHalt: args.patternLoopForceHalt,
    streamRetryCount: args.streamRetryCount,
    patternLoopInjectCount: args.patternLoopInjectCount,
    agentLoopDecisionCount: args.agentLoopDecisionCount,
    textToolReSteerCount: args.textToolReSteerCount,
    toolLimitAutoRecoverCount: 0,
    // Convene-council loop guard. The agent may convene the council at most once
    // per turn — a second convene_council call in the SAME turn does NOT re-run a
    // full (5-10min) council; instead its tool-result is a non-binding suggestion
    // to USE the synthesis already above (respond, or ask_user). Turn-scoped (not
    // per-stream-attempt) so a `continue` restart cannot reset it. Live-caught:
    // the model looped convene→synthesis→convene, burning a second council.
    conveneRunsThisTurn: 0,
    // Unlike the interactive soft cap, an explicit headless limit survives
    // new stream attempts and includes tool-free answer synthesis.
    remainingMainSteps: deps.explicitStepLimit ?? Infinity,
    stallTriggered: false,
    // Time-to-first-byte stall RE-PROMPT: some providers (observed:
    // xai/grok-build-0.1) accept the request then never send the first byte —
    // a single wedged socket, not a down backend, so a fresh request usually
    // goes through. When the watchdog fires with ZERO chunks received this
    // attempt, we re-issue the SAME request up to `maxStallRetries` times
    // (loop-persistent counter). Gated on zero-chunks so it can NEVER restart a
    // turn that already ran tools or emitted text — those go to the partial-
    // answer rescue path instead. maxStallRetries = 0 restores legacy behaviour.
    stallRetryCount: 0,
    // Mid-loop dead-socket CONTINUATION counter (loop-persistent). Distinct from
    // the TTFB re-prompt above: when the watchdog fires AFTER earlier tool steps
    // ran (chunksThisAttempt > 0) but the in-flight step produced zero bytes
    // (chunksThisStep === 0 — observed live: xai/grok-build-0.1 wedges the socket
    // on an inter-step request mid-investigation, session 247a0cea2eac), we
    // append the completed steps' messages to history and re-issue streamText to
    // RESUME from the stalled step. Because completed tool-calls + tool-results
    // are in history, no tool is re-run and no text is duplicated — safe even
    // for write tools (the TTFB re-prompt is NOT, hence its zero-chunks gate).
    // Bounded by the same maxStallRetries cap so a persistently-dead provider
    // still falls through to the partial-answer rescue.
    midLoopStallRetryCount: 0,
    // Output-limit continuation counter (turn-scoped, so a `continue
    // streamAttempt` cannot reset it). A stream attempt that ends with
    // finishReason "length" re-runs with a "continue from where you stopped"
    // message at most this many times; past the cap the reply gets a visible
    // cut-off notice instead. See output-limit-continuation.ts.
    outputLimitContinuations: 0,
    // Session81: a failed text-only synthesis must not silently finish the task.
    // One tool-enabled continuation may repair a typed markup failure; never
    // execute the suppressed command or reset the remaining step budget.
    emptyFinalRecoveries: 0,
    emptyFinalSpentSteps: 0,
    // F3c — per-turn LLM call cap: counts every streamText() invocation
    // (tool round-trip, stall re-prompt, stream retry) and hard-aborts
    // the turn when exceeded.  Prevents the session 526a83cf22df pattern
    // where 3 user messages burnt 82% of 2.44M tokens in 36 LLM calls.
    llmCallsThisTurn: 0,
    // Reactive delegation signal: reference to the top-level cap's live state so
    // this turn's cumulative tool-output load can be reported to the Agent at
    // turn end (drives next-turn sub-session escalation). See reactive-delegation.ts.
    // Typed as the full cap state (not just `{cumulative}`) because the B4
    // compactor also has to invalidate the cap's dedup ledger for results it
    // elides — a pointer at an elided payload is the dead-pointer loop.
    _topLevelCapState: null,
    // Live-queue steering: messages the user typed mid-turn are drained at a
    // prepareStep boundary and accumulated here, then re-appended (deduped) to
    // the messages returned for each subsequent step. Loop-persistent so they
    // survive a stall-reprompt restart of streamText. NOT pushed into
    // deps.messages in v1 — model-context only; the assistant response captures
    // the steering effect and is persisted via appendCompletedTurn.
    pendingSteers: [],
  };
  const TOOL_LIMIT_AUTO_RECOVER_CAP = getToolLimitAutoRecoverCap();
  // A new provider attempt rebuilds tools; keep expensive review allowance
  // outside that loop just like the convene-council request counter.
  const planReviewBudget = deps.planReviewBudget ?? createPlanReviewBudget();
  const explicitLimitNotice = `\n\n[Stopped at --max-tool-rounds ${deps.explicitStepLimit}. Completed tool results are retained.]\n`;
  const COUNCIL_MAX_CONVENES_PER_TURN = (() => {
    const raw = Number.parseInt(process.env.MUONROI_MAX_CONVENES_PER_TURN ?? "", 10);
    return Number.isFinite(raw) && raw >= 1 ? raw : 1;
  })();
  const maxStallRetries = getProviderStallRetries();
  const outputLimitContinuationCap = getOutputLimitContinuationCap();

  const steerEnabled = getSteerInjectionEnabled();

  // Council entry belongs to the leader's tool call, never PIL labels.
  const configuredRoleCount = getEffectiveCouncilRoleCount();
  const autoCouncilMinRoles = getAutoCouncilMinRoles();
  const councilConfigured = isAutoCouncilEnabled() && configuredRoleCount >= autoCouncilMinRoles;
  appendDecisionLog({
    ts: Date.now(),
    sessionId: deps.session?.id ?? null,
    kind: "auto-council",
    taken: false,
    reason: "leader-model-decides",
    meta: { councilConfigured, configuredRoleCount, autoCouncilMinRoles },
  }).catch((err) => {
    logger.error("orchestrator", "Council entry policy logging failed", { error: String(err) });
  });

  if (deps.batchApi) {
    try {
      yield* deps.processMessageBatchTurn({
        userModelMessage,
        userEnrichedMessage,
        observer,
        provider,
        subagents,
        system,
        runtime: turn.runtime,
        modelInfo: turn.modelInfo,
        signal,
      });
    } finally {
      // A1: only the call that OWNS the controller may clear it — mirrors the
      // guard in message-processor.ts's `run()` finally. Without this, a
      // nested processMessage call on the batchApi path (e.g. sprint-runner
      // Step 4b) nulled the owner's controller here, before control ever
      // returned to run()'s own (already ownsController-guarded) finally.
      if (ownsController && deps.getAbortController()?.signal === signal) {
        deps.setAbortController(null);
      }
    }
    return;
  }

  // The turn's tool pipeline is composed here, in ONE call site (tool-pipeline-arg-guard pins
  // it); each stream attempt passes the raw tool set it assembled.
  const buildPipeline = (rawToolSet: ToolSet, contextWindow: number) =>
    buildTurnToolPipeline(rawToolSet, {
      capOptions: {
        maxCumulativeChars: getTopLevelToolBudgetChars(deps.maxToolRounds, contextWindow),
        midTierRatio: 0.5,
        highTierRatio: 0.8,
        label: "top-level",
      },
      dedup: deps.crossTurnDedup,
      readBudget: deps.readBudget,
    });
  const attemptCx: AttemptContext = {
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
  };

  try {
    // The stream-attempt loop (the `streamAttempt` label of the comments above): one
    // runStreamAttempt per iteration, each with fresh AttemptState / StreamCallState.
    while (true) {
      const attemptOutcome = yield* runStreamAttempt(turn, attemptCx);
      if (attemptOutcome.kind === "restart") continue;
      return;
    }
  } catch (err) {
    throw err;
  } finally {
    if (deps.isSubSession) {
      deps.emitSubagentStatus(null);
    }
  }
}
