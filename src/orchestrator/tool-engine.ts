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

import { safeParseJSON } from "@ai-sdk/provider-utils";
import { type ModelMessage, type StopCondition, stepCountIs, streamText, type ToolSet } from "ai";
import { appendCouncilCostLine, formatCouncilCostLine } from "../council/cost.js";
import { breadcrumb } from "../council/crash-breadcrumb.js";
import { formatDegradedLine } from "../council/degraded.js";
import { getEffectiveCouncilRoleCount } from "../council/leader.js";
import { recordArtifact } from "../ee/artifact-cache.js";
import { getCachedAuthToken, getCachedServerBaseUrl } from "../ee/auth.js";
import { routeFeedback, routeModel } from "../ee/bridge.js";
import { getDefaultEEClient } from "../ee/intercept.js";
import { getMistakeDetector } from "../ee/mistake-detector.js";
import { fireAndForgetPhaseOutcome } from "../ee/phase-outcome.js";
import * as phaseTracker from "../ee/phase-tracker.js";
import { buildScope as buildScopeForVeto } from "../ee/scope.js";
import { fireTrajectoryEvent } from "../ee/session-trajectory.js";
import { getTenantId as getTenantIdForVeto } from "../ee/tenant.js";
import type {
  PostToolUseFailureHookInput,
  PostToolUseHookInput,
  PreToolUseHookInput,
  SessionStartHookInput,
  StopFailureHookInput,
  StopHookInput,
  UserPromptSubmitHookInput,
} from "../hooks/types";
import { acquireMcpTools } from "../mcp/client-pool";
import { publishNeedsKey } from "../mcp/needs-key-bus";
import { dropRedundantFsMcpTools, filterMcpServersByMessage } from "../mcp/smart-filter";
import { getModelInfo } from "../models/registry.js";
import {
  cheapModelShellLine,
  injectCheapModelPlaybook,
  injectCheapModelShellDirective,
  shouldInjectCheapModelPlaybook,
} from "../pil/cheap-model-playbook.js";
import { injectCheapModelWorkbook, shouldInjectCheapModelWorkbook } from "../pil/cheap-model-workbooks.js";
import type { DiscoveryInteractionHandler } from "../pil/discovery-types.js";
import {
  applyPilSuffix,
  getResponseTaskType,
  getResponseToolSet,
  isResponseTool,
  normalizeStructuredResponseTaskType,
  runPipeline,
  shouldHaltOnResponseTool,
} from "../pil/index.js";
import { isContinuationPhrase } from "../pil/layer1-intent.js";
import { isMetaAnalysisPrompt, isPlanExecution } from "../pil/layer6-output.js";
import { taskTypeToMaxTokens, taskTypeToReasoningEffort, taskTypeToTier } from "../pil/task-tier-map.js";
import { mentionsEcosystemScope } from "../playbook/directives.js";
import { getProviderCapabilities } from "../providers/capabilities.js";
import { takeNoAutoCompactionNotice } from "../providers/custom/context-notice.js";
import { loadKeyForProvider } from "../providers/keychain.js";
import {
  bridgeMcpToolResult,
  getVisionGuidanceForTextOnly,
  listCachedImages,
  scrubImagePayloadsInMessages,
} from "../providers/mcp-vision-bridge.js";
import { InputCeilingExceededError } from "../providers/model-gate";
import { captureToolSchemas } from "../providers/patch-zod-schema.js";
import { noteProviderRateLimited } from "../providers/rate-ledger.js";
import {
  beginProviderBackoff,
  endProviderBackoff,
  isRateLimitError,
  isRateLimitRetryExhausted,
  rateLimitBackoffMs,
  retryAfterMsFromError,
} from "../providers/rate-limit-backoff.js";
import {
  buildTurnProviderOptions,
  detectProviderForModel,
  type ResolvedModelRuntime,
  requireRuntimeProvider,
  resolveMaxOutputTokensParam,
  type resolveModelRuntime,
  resolveTemperatureParam,
} from "../providers/runtime.js";
import { generateTextStreamed } from "../providers/streamed-generate.js";
import { ToolCallMarkupLeakError } from "../providers/tool-markup-guard.js";
import type { ProviderId } from "../providers/types.js";
import { needsVisionProxy, proxyVision } from "../providers/vision-proxy.js";
import { wireDebug } from "../providers/wire-debug.js";
import { reportRouteOutcome } from "../router/decide.js";
import { decideStepRouting, eeSamrGuidance, getStepRouterConfig } from "../router/step-router.js";
import { routerStore } from "../router/store.js";
import { statusBarStore } from "../state/status-bar-store.js";
import { isDebugEnabled, type PipelineStep, recordTurnTrace, type TurnTrace } from "../state/turn-trace.js";
import {
  getNextMessageSequence,
  logInteraction,
  markMessageErrored,
  markToolCallErrored,
  persistMessageWriteAhead,
  persistToolCallWriteAhead,
  persistToolResultWriteAhead,
  type SessionStore,
} from "../storage/index.js";
import { persistSessionExperience } from "../storage/session-experience-store.js";
import { createBuiltinTools, setLiveToolSet } from "../tools/registry.js";
import { snapshotFromTodoWriteArgs } from "../tools/todo-write-snapshot.js";
import { visionToolsNeeded } from "../tools/vision-gate.js";
import type { SessionInfo, StreamChunk, SubagentStatus, ToolCall } from "../types/index";
import { appendDecisionLog } from "../usage/decision-log.js";
import { isBackgroundAutoWakeEnabled } from "../utils/background-jobs.js";
import { setLoopBreadcrumb } from "../utils/event-loop-monitor.js";
import { abortableStream } from "../utils/llm-deadline.js";
import { isTuiActive, logger } from "../utils/logger.js";
import { openUrl } from "../utils/open-url.js";
import type { PermissionMode } from "../utils/permission-mode.js";
import {
  effectiveCompactionWindowTokens,
  getAutoCouncilMinRoles,
  getFirstTokenTimeoutMs,
  getProviderProgressTimeoutMs,
  getProviderStallRetries,
  getProviderStallTimeoutMs,
  getSteerInjectionEnabled,
  getTopLevelCompactHysteresis,
  getTopLevelCompactKeepLast,
  getTopLevelCompactTailBudgetChars,
  getTopLevelCompactThresholdChars,
  getTopLevelCompactWindowFraction,
  getTopLevelToolBudgetChars,
  isAutoCouncilEnabled,
  isProviderDisabled,
  loadMcpServers,
  loadValidSubAgents,
} from "../utils/settings";
import { isFirstTurnToolsEnabledByProject } from "../utils/settings.js";
import { resolveShell } from "../utils/shell.js";
import { isFlowHardGateEnabled } from "../workflow/flags.js";
import { evaluateMutationGate, WORKFLOW_READ_ONLY_TOOLS } from "../workflow/mutation-gate.js";
import { createPlanReviewBudget } from "../workflow/review-budget.js";
import type { AbortContext } from "./abort.js";
import type { LegacyProvider, ProcessMessageObserver } from "./agent-options";
import type { AskUserAskInfo } from "./ask-user.js";
import { foldDynamicTailIntoUserMessage, splitFrontAndDynamicTail } from "./cache-prefix.js";
import { consumeProactiveCompact, getCompactionFocus } from "./compact-request.js";
import { relaxCompactionSettings } from "./compaction";
import { evaluateCompactionConsult } from "./compaction-consult.js";
import { takeProposerStallNotice } from "./compaction-stall-notice.js";
import {
  buildCompletionFooter,
  checkCompletionClaim,
  findCompletionClaim,
  latestOpenTodos,
} from "./completion-check.js";
import { completionScopeGuidance, ownedCompletionScope, ownedFlowTaskStage } from "./completion-scope.js";
import { readContextPreservation } from "./context-preservation.js";
import { buildConvergenceMirror } from "./convergence-mirror.js";
import type { CouncilManager } from "./council-manager.js";
import { consumeCouncilConvene, hasPendingCouncilConvene, peekCouncilConveneToolCallId } from "./council-request.js";
import type { CrossTurnDedup } from "./cross-turn-dedup.js";
import { wrapToolSetWithDedup } from "./cross-turn-dedup.js";
import {
  buildDispatchStatusLine,
  type DispatchStepLike,
  explicitEndTurnDispatch,
  isEndTurnAfterDispatchEnabled,
  type StartedJob,
} from "./dispatch-only-turn.js";
import { humanizeApiError, isAuthenticationError, isContextLimitError, summarizeApiErrorForLog } from "./error-utils";
import { buildGroundingFootnote, findUnverifiedClaims } from "./grounding-check.js";
import { isInteractivePaused } from "./interactive-pause.js";
import { buildInterruptedTurnNote } from "./interrupted-turn.js";
import { createNoProgressGuard } from "./no-progress-guard.js";
import { filterExecutionTools, liveWorkerModelIds, withOrchestratorContract } from "./orchestration-policy.js";
import {
  appendNoticeToFinalMessages,
  buildOutputLimitContinuationPrompt,
  buildOutputLimitNotice,
  decideOutputLimitAction,
  getOutputLimitContinuationCap,
  type OutputLimitAction,
} from "./output-limit-continuation.js";
import type { PendingCallsLog } from "./pending-calls.js";
import { stableCallId } from "./pending-calls.js";
import { assertRequestFitsContext, createPromptMeasurer, recordPreparedRequest } from "./prompt-breakdown.js";
import {
  applyModelConstraints,
  buildMcpCapabilityBlock,
  buildSystemPromptParts,
  MAX_LLM_CALLS_PER_TURN,
} from "./prompts";
import { extractProviderOptionsShape } from "./provider-options-shape.js";
import type { ReadPathBudget } from "./read-path-budget.js";
import { wrapToolSetWithReadBudget } from "./read-path-budget.js";
import { containsEncryptedReasoning, sanitizeModelMessages } from "./reasoning";
import { repairToolCallHook } from "./repair-tool-call.js";
import { wrapToolSetWithRepeatRefusal } from "./repeat-failure-refusal.js";
import {
  buildRepetitionReminder,
  recordAssistantBurst,
  shouldInjectRepetitionReminder,
} from "./repetition-detector.js";
import { classifyStreamError } from "./retry-classifier.js";
import type { SafetyOverrideAskInfo, SafetyOverrideVerdict } from "./safety-askcard.js";
import { parseSafetyBlock, shouldAutoAllowYolo } from "./safety-intercept.js";
import {
  forcedFinalize,
  getSessionLastTask,
  incSessionStep,
  parseBudgetOverride,
  recordSessionLastTask,
  resetSessionStep,
  resolveCeiling,
} from "./scope-ceiling.js";
import {
  buildCheckpointReminder,
  buildScopeReminder,
  type ComplexitySize,
  cadenceForSize,
  StickyAnnotations,
  shouldInjectCeilingCrossing,
  shouldInjectReminder,
  shouldInjectSoftWarn,
  shouldPreWarnCompaction,
} from "./scope-reminder.js";
import {
  formatElisionManifest,
  getSessionExperienceCounts,
  recordCompaction,
  recordElision,
} from "./session-experience.js";
import {
  attemptStallRescue,
  detectReplyLanguageHint,
  pushStallToolResult,
  type StallToolResult,
} from "./stall-rescue.js";
import {
  createStallWatchdog,
  STALL_ERROR_MESSAGE,
  shouldContinueAfterMidLoopStall,
  shouldRepromptStall,
  stallRepromptBackoffMs,
} from "./stall-watchdog.js";
import { planSteerInjection } from "./steer-inbox.js";
import type { SubAgentCapOptions, SubAgentCapState } from "./sub-agent-cap.js";
import { noteElidedForCap, wrapToolSetWithCap } from "./sub-agent-cap.js";
import {
  applyAnthropicPromptCaching,
  applyCompactionHysteresis,
  compactSubAgentMessages,
  cumulativeMessageChars,
  estimateCompactionPressure,
  initCompactionHysteresisState,
} from "./subagent-compactor.js";
import { foldMidConversationSystemMessages } from "./system-message-fold.js";
import { projectTaskContext, TaskContext } from "./task-context.js";
import {
  buildTextToolResteerMessage,
  describeLeakedToolCalls,
  detectTextEmittedToolCall,
  parseLeakedToolCalls,
} from "./text-tool-call-detector.js";
import { beginToolActivity, endToolActivity, isToolActivityLive, withToolActivity } from "./tool-activity.js";
import {
  buildToolApprovalInfo,
  type ToolApprovalAskInfo,
  type ToolApprovalVerdict,
  toolApprovalDeniedResult,
} from "./tool-approval.js";
import { getToolLimitAutoRecoverCap, shouldAutoRecoverToolLimit } from "./tool-limit-auto-recover.js";
import { createToolLoopCapPredicate, resolveTurnStepLimits, type ToolLoopCapAsk } from "./tool-loop-cap.js";
import {
  buildToolRepetitionAbortMessage,
  recordToolError as recordToolRepetitionError,
  recordToolSuccess as recordToolRepetitionSuccess,
} from "./tool-repetition-detector.js";
import {
  buildVerificationFootnote,
  checkVerificationClaims,
  outcomesFromMessages,
  recordVerifications,
} from "./verification-claims.js";

/**
 * Resolve the per-turn `maxOutputTokens` budget.
 *
 * Normally the budget is derived from the PIL-classified `taskType`
 * (`taskTypeToMaxTokens`). But a PLAN-EXECUTION turn — a handoff into the host
 * orchestrator via `processMessageFn` carrying an already-reviewed plan, marked
 * with `SPRINT_EXECUTION_MARKER` (/ideal) or `COUNCIL_PLAN_EXECUTION_MARKER`
 * (the council's per-phase loop) — is a KNOWN code-writing task that must not
 * be starved by a noisy classify. Observed live (2026-07-10, flow-core
 * migration): the impl prompt was classified `analyze`/default → capped at
 * 4_096 output → the model spent the whole budget narrating its plan, hit
 * `finishReason:"length"` mid-word, produced ZERO code, and the turn wedged.
 *
 * Fix: for a plan-execution turn, floor the budget at the build/generate
 * tier (12_288) regardless of the classified type. Scoped to the markers only
 * (NOT the broad `isImplementationIntent`) so ordinary refactor/debug turns
 * keep their intentionally tighter L6 budgets.
 *
 * I3: this used to call `isSprintPlanExecution` directly, so when the council
 * marker was added it landed in pipeline.ts alone — `pipeline.ts` forces
 * `deliverableKind:"code"` but leaves `taskType` alone, so a council phase turn
 * classified `analyze` got exactly the 4,096-token cap described above.
 */
export function resolveTurnMaxOutputTokens(pilCtx: { taskType: string | null; raw?: string }): number {
  const base = taskTypeToMaxTokens(pilCtx.taskType);
  if (isPlanExecution(pilCtx.raw ?? "")) {
    return Math.max(base, taskTypeToMaxTokens("build"));
  }
  return base;
}

/**
 * F2 — approximate the char cost of the FIXED prompt envelope (system +
 * tools JSON-Schema) that streamText re-sends on every step. Used to feed
 * the compactor a realistic total-prompt size so it fires when billed input
 * is actually large, not when only `messages[]` is.
 */
function computeEnvelopeChars(system: unknown, tools: unknown): number {
  let n = 0;
  if (typeof system === "string") n += system.length;
  else if (system && typeof system === "object") {
    try {
      n += JSON.stringify(system).length;
    } catch (err) {
      // Best-effort estimate: an unserializable system prompt adds 0. Debug — per step.
      logger.debug("orchestrator", "compaction envelope: system prompt not serializable", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (tools && typeof tools === "object") {
    try {
      n += JSON.stringify(tools).length;
    } catch (err) {
      // Best-effort estimate: unserializable tool schemas add 0. Debug — per step.
      logger.debug("orchestrator", "compaction envelope: tool schemas not serializable", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return n;
}

/** `.catch` handler for a hook whose failure must not fail the turn — logged, never swallowed. */
function hookFailed(event: string, sessionId: string | undefined): (err: unknown) => void {
  return (err) => {
    logger.warn("orchestrator", `${event} hook failed`, {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  };
}

/** `.catch` handler for the fire-and-forget post-turn compaction. */
function postTurnCompactFailed(sessionId: string | undefined): (err: unknown) => void {
  return (err) => {
    logger.warn("orchestrator", "postTurnCompact failed", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  };
}

/**
 * Telemetry writes (logInteraction / harness events) are best-effort and must
 * never break a turn, but a failing write must not vanish either: log it at
 * debug with the event name so a missing telemetry row is diagnosable.
 */
function logTelemetryFailure(event: string, err: unknown): void {
  logger.debug("orchestrator", `[tool-engine] telemetry write failed: ${event}`, {
    error: err instanceof Error ? err.message : String(err),
  });
}

import type { ConversationState } from "./conversation-state.js";
import {
  combineAbortSignals,
  getFinishReason,
  getStepNumber,
  getUsage,
  notifyObserver,
  toToolCall,
  toToolResult,
} from "./tool-utils";
import { pingTurnProgress, startPeriodicTurnProgressPing } from "./turn-progress.js";
import type { TurnRunnerDepsBase } from "./turn-runner-deps.js";

/**
 * Session-scoped cache for [EE Session Guidance] dedup. Maps sessionId to the
 * sha256 prefix of the last-injected guidance content. Prevents the same block
 * from being re-injected on every turn — once the model has seen a set of
 * guidance entries it stays informed until new entries arrive.
 */
const _injectedGuidanceSha = new Map<string, string>();

/**
 * Dependency surface the MessageProcessor needs to reach back into Agent
 * state without holding a circular reference. `messages` is a read-only view;
 * writes go through `conversation` so messages and seqs stay aligned. Method
 * callbacks delegate to Agent private methods.
 */
export interface MessageProcessorDeps extends TurnRunnerDepsBase {
  readonly isSubSession?: boolean;
  // ---- Read/write state references --------------------------------------
  // (messages, bash, mode, maxToolRounds, schedules, sendTelegramFile inherited)
  /** The conversation (messages + seqs). Every write goes through its methods. */
  readonly conversation: ConversationState;
  /** Session bookkeeping. */
  readonly session: SessionInfo | null;
  readonly sessionStore: SessionStore | null;
  readonly modelId: string;
  readonly providerId: ProviderId;
  readonly batchApi: boolean;
  readonly permissionMode: PermissionMode;
  readonly externalAbortContext: AbortContext | null;
  readonly pendingCalls: PendingCallsLog | null;
  readonly councilManager: CouncilManager;
  readonly crossTurnDedup: CrossTurnDedup | null;
  readonly readBudget: ReadPathBudget | null;
  readonly priorWarningIdsInSession: Set<string>;
  readonly sessionEEGuidance: Map<string, { toolName: string; message: string; why: string; confidence: number }>;
  readonly flowReady: Promise<void> | null;

  // ---- Scalar getters / setters -----------------------------------------
  getAbortController(): AbortController | null;
  setAbortController(ctrl: AbortController | null): void;
  getSessionStartHookFired(): boolean;
  setSessionStartHookFired(v: boolean): void;
  getPlanContext(): string | null;
  setPlanContext(v: string | null): void;
  getResumeDigest(): string | null;
  setResumeDigest(v: string | null): void;
  getActiveRunId(): string | null;
  getPendingCwdNote(): string | null;
  setPendingCwdNote(v: string | null): void;
  setPilActive(v: boolean): void;
  setPilEnrichmentDelta(n: number): void;
  setCurrentCallId(id: string): void;
  setLastPromptBreakdown(
    b: {
      systemChars: number;
      staticPrefixChars: number;
      dynamicSuffixChars: number;
      playwrightGuidanceChars: number;
      messagesChars: number;
      messagesCount: number;
      toolsChars: number;
      toolsCount: number;
    } | null,
  ): void;
  setTurnUserGoalExcerpt(v: string): void;
  setTurnAssistantReasoning(v: string): void;
  appendTurnAssistantReasoning(delta: string): void;
  getTurnAssistantReasoning(): string;
  setPriorWarningIdsInSession(s: Set<string>): void;
  setMessages(messages: ModelMessage[]): void;

  // ---- Behavior delegators ----------------------------------------------
  requireProvider(): LegacyProvider;
  emitSubagentStatus(status: SubagentStatus | null): void;
  consultParentSession?: (question: string) => Promise<string>;
  fireHook(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{
    blocked: boolean;
    blockingErrors: Array<{ command: string; stderr: string }>;
    preventContinuation: boolean;
    additionalContexts: string[];
    results: import("../hooks/types.js").HookResult[];
    eeMatches: import("../hooks/types.js").EEMatchEntry[];
  }>;
  consumeBackgroundNotifications(): Promise<string[]>;
  initOAuthProvider(): Promise<void>;
  buildRecentTurnsSummary(): string | null;
  estimateProjectSize(): "small" | "medium" | "large" | null;
  countFilesTouched(): number;
  /**
   * Host approval for a tool call that must be confirmed (safe mode: main's own
   * read_file/grep). Awaited inside the tool's execute so the turn continues
   * with the real result or a denial result — see tool-approval.ts.
   */
  askToolApproval?: (info: ToolApprovalAskInfo, signal?: AbortSignal) => Promise<ToolApprovalVerdict>;
  /**
   * Tool-loop cap askcard hook (Claude-Code-style "continue?" prompt).
   *
   * Fires when the streamText loop reaches `maxToolRounds`. Returning
   * `"continue"` raises the cap by `bumpBy` and lets the loop run; `"stop"`
   * halts gracefully (no error). When undefined the loop hard-stops as before
   * — preserves backward compat for batch / headless paths that have no UI to
   * surface the askcard.
   */
  /**
   * Live-queue steering drain (UI-provided). Returns and CLEARS any messages
   * the user typed while this turn is streaming, so prepareStep can inject them
   * mid-turn. Undefined / returns [] → no steering (legacy deferred queue).
   */
  drainSteerMessages?: () => { text: string }[];
  appendMidTurnMessages?: (msgs: ModelMessage[]) => void;
  askToolLoopContinue?: ToolLoopCapAsk;
  /** Safety override handler — invoked when a tool call is blocked by the safety filter. */
  askSafetyOverride?: (info: SafetyOverrideAskInfo) => Promise<SafetyOverrideVerdict>;
  /** ask_user handler — invoked when the model calls the `ask_user` tool; resolves the human's answer. */
  askUser?: (info: AskUserAskInfo) => Promise<string>;
  resolveAskUserJobTitle?: (id: string) => Promise<string | undefined>;
  /** Feature B2 — enter_ideal handler; records a pending product-loop request on the orchestrator. */
  enterIdeal?: (idea: string) => void;
  runCouncilV2(
    userMessage: string,
    opts: {
      skipClarification: boolean;
      infrastructure?: boolean;
      observer?: ProcessMessageObserver;
      userModelMessage: ModelMessage;
      /** Agent-convened run: no human to answer the launch / preflight / escalation cards. */
      suppressPreDebateCards?: boolean;
      /** Agent-convened run: the CLI must not hardcode what happens after the debate. */
      suppressPostDebate?: boolean;
      /** Gate A — thread the main turn's already-classified scopeKind so runCouncil skips a redundant self-classify round-trip. */
      externalTopic?: boolean;
      skipPil?: boolean;
      synthesisOutputContract?: string;
      /** R35 — "fixed" marks a workflow contract council (RunCouncilOptions.languagePolicy). */
      languagePolicy?: "fixed";
      /** F3 — the run's council record (carries `degraded`), handed over before persistence. */
      onCouncilRecord?: import("../council/index.js").RunCouncilOptions["onCouncilRecord"];
      abortSignal?: AbortSignal;
    },
  ): AsyncGenerator<StreamChunk, void, unknown>;
  processMessage(
    userMessage: string,
    observer?: ProcessMessageObserver,
    images?: Array<{ path: string; mediaType: string; base64: string }>,
  ): AsyncGenerator<StreamChunk, void, unknown>;
  processMessageBatchTurn(args: {
    userModelMessage: ModelMessage;
    userEnrichedMessage: ModelMessage;
    observer?: ProcessMessageObserver;
    provider: LegacyProvider;
    subagents: unknown[];
    system: string;
    runtime: ReturnType<typeof resolveModelRuntime>;
    modelInfo: ReturnType<typeof getModelInfo>;
    signal: AbortSignal;
  }): AsyncGenerator<StreamChunk, void, unknown>;
}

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

/**
 * Max response-tool (`respond_*`) calls tolerated within a single turn before
 * the orchestrator finalizes early with the best answer buffered so far. A
 * well-behaved turn emits the response tool ONCE; a hedge-then-answer emits 2.
 * Beyond that is degenerate spam (session 8d8f498268ed: 80× identical
 * respond_general in one generation). Set to 3 so the legitimate ≤2 patterns
 * are never cut short.
 */
const RESPONSE_TOOL_SPAM_CAP = 3;

async function hasPendingPlanReview(message: ModelMessage | undefined): Promise<boolean> {
  if (message?.role !== "tool") return false;
  for (const part of message.content) {
    if (part.type !== "tool-result" || part.toolName !== "flow_plan_review") continue;
    const output = part.output;
    const parsed = output.type === "text" ? await safeParseJSON({ text: output.value }) : undefined;
    const receipt = parsed?.success ? parsed.value : output.type === "json" ? output.value : undefined;
    if (
      receipt &&
      typeof receipt === "object" &&
      !Array.isArray(receipt) &&
      receipt.ok === true &&
      receipt.pending === true &&
      receipt.nextAction === "await_background_result"
    )
      return true;
  }
  return false;
}

/**
 * Rewrites tool-result parts in the AI SDK's final response history if the
 * user manually approved a safety-blocked command. This ensures the model sees
 * its own retry context accurately (as a success) rather than a repeated block
 * message, avoiding infinite retry loops or hallucinated failures.
 */
export function rewriteSafetyApprovedToolResults<T extends { role: string; content?: any }>(messages: T[]): T[] {
  const _globalSafety = globalThis as typeof globalThis & {
    __muonroiSafetyApproved?: Map<string, { kind: "once" | "session"; command: string }>;
  };
  const approvedMap = _globalSafety.__muonroiSafetyApproved;
  if (!approvedMap || approvedMap.size === 0) {
    return messages;
  }
  return messages.map((m) => {
    if (m.role !== "tool" || !Array.isArray(m.content)) return m;
    let changed = false;
    const newContent = m.content.map((part: any) => {
      if (part.type === "tool-result" && typeof part.toolCallId === "string") {
        const approved = approvedMap.get(part.toolCallId);
        if (approved) {
          changed = true;
          return {
            ...part,
            isError: false,
            result: `Approved (${approved.kind}): blocked command was allowed by user`,
          };
        }
      }
      return part;
    });
    return changed ? ({ ...m, content: newContent } as T) : m;
  });
}

/**
 * Run a workflow review council (plan review / verify review) inline and hand back what the
 * host needs to judge it: the synthesis, the leader fallbacks it recorded (F3: degraded),
 * and what it spent plus the optional work its budget skipped (FC3: NOT degraded).
 * A plain string means "no record to report". Exported for testing.
 */
export async function runWorkflowReviewCouncil(
  deps: Pick<MessageProcessorDeps, "runCouncilV2" | "councilManager">,
  topic: string,
  councilSignal: AbortSignal | undefined,
  callSignal: AbortSignal | undefined,
  synthesisOutputContract?: string,
): Promise<
  | string
  | {
      synthesis: string;
      degraded?: import("../council/types.js").CouncilDegradedStep[];
      cost?: import("../council/types.js").CouncilCost;
      budgetStop?: import("../council/types.js").CouncilBudgetStop;
    }
> {
  callSignal?.throwIfAborted();
  // Reset before draining so a generator that throws BEFORE setting synthesis
  // (orchestrator.setLastSynthesis) cannot return a STALE synthesis from a prior council run.
  deps.councilManager.setLastSynthesis(null);
  // F3 — the plan review must know when the council's leader steps fell back; the synthesis
  // text alone cannot say so.
  let councilDegraded: import("../council/types.js").CouncilDegradedStep[] = [];
  // FC3 — what the review spent and the optional work its budget skipped (NOT degraded).
  let councilCost: import("../council/types.js").CouncilCost | undefined;
  let councilBudgetStop: import("../council/types.js").CouncilBudgetStop | undefined;
  const gen = deps.runCouncilV2(topic, {
    infrastructure: true,
    abortSignal: councilSignal,
    skipClarification: true,
    skipPil: true,
    synthesisOutputContract,
    // R35 — workflow council (plan / verify review): fixed output language.
    languagePolicy: "fixed",
    userModelMessage: { role: "user", content: `/council ${topic}` },
    // Model-callable debate: no human is at the composer mid-tool-call (suppressPreDebateCards)
    // and the synthesis is returned to the model as the tool result so the model decides the
    // follow-up (suppressPostDebate) — same as convene_council.
    suppressPreDebateCards: true,
    suppressPostDebate: true,
    onCouncilRecord: (record: import("../council/types.js").CouncilMemoryRecord) => {
      councilDegraded = record.degraded ?? [];
      councilCost = record.cost;
      councilBudgetStop = record.budgetStop;
    },
  });
  // Capture a tail of content chunks so an empty-synthesis failure (provider unreachable /
  // sub-phase fail-open / abort — all of which yield a content hint then `return null`)
  // surfaces a real reason in the log instead of a silent "".
  let lastContentHint = "";
  for await (const chunk of gen) {
    callSignal?.throwIfAborted();
    const text = (chunk as { type?: string; content?: string })?.content;
    if ((chunk as { type?: string })?.type === "content" && typeof text === "string" && text.trim()) {
      lastContentHint = text.trim().slice(-200);
    }
  }
  callSignal?.throwIfAborted();
  const synthesis = deps.councilManager.lastSynthesis ?? "";
  if (!synthesis.trim()) {
    // No-Silent-Catch: the debate produced no synthesis. plan-council will retry then fall back
    // to the perspective path — log why here so the failure is diagnosable remotely.
    console.error(
      `[tool-engine] plan-review runDebate returned empty synthesis` +
        `${lastContentHint ? ` (last council chunk: ${lastContentHint})` : ""}`,
    );
  }
  return councilDegraded.length > 0 || councilCost || councilBudgetStop
    ? {
        synthesis,
        ...(councilDegraded.length > 0 ? { degraded: councilDegraded } : {}),
        ...(councilCost ? { cost: councilCost } : {}),
        ...(councilBudgetStop ? { budgetStop: councilBudgetStop } : {}),
      }
    : synthesis;
}

/**
 * Run the agent-convened council (convene_council) and return the text spliced back as the
 * tool result: the synthesis plus the one-line council cost (FC3), or the "could not
 * produce a conclusion" fallback. Exported so the splice value is testable without
 * driving the whole turn loop.
 *
 * The terminal `done` runCouncilV2 emits is filtered: letting it through would finalize the
 * UI turn BEFORE the caller restarts streamText, so the model's post-council continuation
 * would be orphaned/invisible (live-caught: council ran, synthesis produced, no final
 * answer rendered). The caller continues the SAME turn itself.
 */
export async function* runConveneCouncil(
  deps: Pick<MessageProcessorDeps, "runCouncilV2" | "councilManager">,
  userMessage: string,
  args: {
    observer?: ProcessMessageObserver;
    userModelMessage: ModelMessage;
    externalTopic: boolean;
    reason?: string;
  },
): AsyncGenerator<StreamChunk, { synthesis: string | null; spliceValue: string }, unknown> {
  let costLine = "";
  // F3c — the model reads this result as the council's verdict; a degraded run must say so.
  let degradedLine = "";
  for await (const chunk of deps.runCouncilV2(userMessage, {
    // convene_council: the model called this mid-turn with no human waiting at the composer,
    // and the synthesis is spliced back as the tool result for the model to reason about.
    // Both suppressions stay on — behaviour unchanged by the C2 split.
    suppressPreDebateCards: true,
    suppressPostDebate: true,
    skipClarification: true,
    skipPil: true,
    observer: args.observer,
    userModelMessage: args.userModelMessage,
    externalTopic: args.externalTopic,
    onCouncilRecord: (record: import("../council/types.js").CouncilMemoryRecord) => {
      costLine = formatCouncilCostLine(record.cost, record.budgetStop);
      degradedLine = formatDegradedLine(record.degraded);
    },
  })) {
    if ((chunk as { type?: string }).type === "done") continue;
    yield chunk;
  }
  const synthesis = deps.councilManager.lastSynthesis;
  const spliceValue =
    synthesis && synthesis.trim().length > 0
      ? appendCouncilCostLine(degradedLine ? `${degradedLine}\n\n${synthesis}` : synthesis, costLine)
      : `[Council could not produce a conclusion${args.reason ? ` for: ${args.reason}` : ""}. Proceed using your own judgment.]`;
  return { synthesis, spliceValue };
}

/**
 * Replace the `result` value of a single tool-result part (matched by
 * toolCallId) in an AI-SDK message history, in place, preserving the
 * tool-call/tool-result pairing. Used by the convene_council path to splice the
 * council synthesis into the placeholder tool_result the model saw, so on the
 * restarted step the model reads the conclusion as that tool's result. Pure +
 * exported for unit testing. Returns the same array reference untouched when the
 * toolCallId is absent (with a caller-visible `replaced` flag).
 */
export function spliceConveneToolResult<T extends { role: string; content?: any }>(
  messages: T[],
  toolCallId: string | null,
  value: string,
): { messages: T[]; replaced: boolean } {
  if (!toolCallId) return { messages, replaced: false };
  let replaced = false;
  const out = messages.map((m) => {
    if (m.role !== "tool" || !Array.isArray(m.content)) return m;
    let changed = false;
    const newContent = m.content.map((part: any) => {
      if (part?.type === "tool-result" && part?.toolCallId === toolCallId) {
        changed = true;
        replaced = true;
        // SDK v6 validates output as a typed value before the next model call.
        // Keep the legacy result field for older consumers and preserve pairing.
        return { ...part, isError: false, output: { type: "text", value }, result: value };
      }
      return part;
    });
    return changed ? ({ ...m, content: newContent } as T) : m;
  });
  return { messages: replaced ? out : messages, replaced };
}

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

export class SimpleMutex {
  private queue: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    let resolveLock!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      resolveLock = resolve;
    });
    const previous = this.queue;
    this.queue = lockPromise;
    await previous;
    try {
      return await fn();
    } finally {
      resolveLock();
    }
  }
}

import { stripDsmlMarkup } from "./message-processor.js";

/** Tools that produce zero side-effects — safe for Q&A-only (direct-answer) mode. */
function stripWriteTools(tools: ToolSet): ToolSet {
  const readonly = new Set([
    "read_file",
    "grep",
    "bash_output_get",
    "process_list",
    "delegation_read",
    "delegation_ack",
    "delegation_list",
    "ee_query",
    "ee_health",
    "usage_forensics",
    "lsp_query",
    "setup_guide",
    "convene_council",
    "read_pil_context",
    "selfverify_status",
    "selfverify_result",
    "selfverify_list",
    "list_vision_cache",
    "ee_feedback",
    "ee_write",
  ]);
  const result: Record<string, unknown> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (readonly.has(name) || name.startsWith("respond_") || name.startsWith("mcp_")) {
      result[name] = tool;
    }
  }
  return result as ToolSet;
}

/**
 * Pure tool-set selection for a turn — extracted from `executeToolEngine`'s
 * assembly so it is unit-testable without the whole tool-engine's I/O
 * plumbing. Exported for the test.
 *
 * Precedence (first match wins):
 *   1. The provider itself does not support client tools at all → none,
 *      full stop (a hard capability ceiling — nothing below can override it).
 *   2. `firstTurnToolsEnabled` (round-12 parity fix G2, made opt-in in
 *      round 2): the FIRST turn of a session, when the project has
 *      EXPLICITLY set `firstTurnTools: true` in `.muonroi-cli/settings.json`
 *      (see `isFirstTurnToolsEnabledByProject`) → the full tool set. A
 *      project instruction may require a tool call unconditionally at
 *      session start (e.g. "run briefing.sh first") regardless of how
 *      trivial the user's own first message looks; giving zero (or
 *      read-only-only) tools on that turn left the model with an
 *      instruction it could not follow, and it emitted raw native
 *      tool-call markup as its entire answer trying anyway (measured live,
 *      session 08a9c9a84990 — see FINDINGS.md G1/G2). Bounded to the FIRST
 *      turn only, so an ordinary LATER chitchat turn still saves tokens.
 *      Round 2: this used to trigger on merely HAVING an
 *      AGENTS.md/CLAUDE.md (`loadCustomInstructions() !== null`) — a real
 *      cost/latency change (more tool schemas in the first prompt) for
 *      every project with an instructions file, most of which have no
 *      session-start-script requirement at all. Now explicit opt-in;
 *      default (unset) behaviour for every other project is unchanged.
 *   3. `isChitchat` with no prior tool-turn in history → none (the
 *      pre-existing BUG-A-guarded token-saving path).
 *   4. `isDirectAnswer` with no prior tool-turn → read-only tools only.
 *   5. Otherwise → the full base tool set.
 */
export function selectRawToolSet(opts: {
  baseTools: ToolSet;
  supportsClientTools: boolean;
  firstTurnToolsEnabled: boolean;
  isChitchat: boolean;
  isDirectAnswer: boolean;
  priorTurnHadTools: boolean;
}): ToolSet {
  if (!opts.supportsClientTools) return {};
  if (opts.firstTurnToolsEnabled) return opts.baseTools;
  if (opts.isChitchat && !opts.priorTurnHadTools) {
    const controls: ToolSet = {};
    for (const name of ["convene_council", "read_pil_context"]) {
      if (opts.baseTools[name]) controls[name] = opts.baseTools[name];
    }
    return controls;
  }
  if (opts.isDirectAnswer && !opts.priorTurnHadTools) return stripWriteTools(opts.baseTools);
  return opts.baseTools;
}

// Additional types
export interface ToolEngineArgs {
  /** Typed so a write to the read-only `deps.messages` view fails tsc; writes go through `deps.conversation`. */
  deps: MessageProcessorDeps;
  [key: string]: any;
}

export async function* executeToolEngine(args: ToolEngineArgs): AsyncGenerator<StreamChunk, void, unknown> {
  let {
    deps,
    // A1: threaded from message-processor.ts's `run()` — true only when THIS
    // call created/owns `deps`'s AbortController. A nested call (e.g. sprint-
    // runner Step 4b's completeness re-check) reuses the owner's controller
    // and must never null it out here — see the batchApi branch below.
    ownsController,
    stepRouterPhase,
    phase2Runtime,
    runtime,
    modelInfo,
    _debugSteps,
    _ceilingHit,
    userMessage,
    pilCtx,
    turnModelId,
    turnProvider,
    _stepCeiling,
    userModelMessage,
    userEnrichedMessage,
    signal,
    observer,
    taskHash,
    provider,
    system,
    routerStore,
    attemptedOverflowRecovery,
    patternLoopForceHalt,
    userWriteAheadSeq,
    streamRetryCount,
    MAX_STREAM_RETRIES,
    subagents,
    systemParts,
    toolTurnSystem,
    playwrightGuidance,
    _hasResponseTools,
    _pilResponseTools,
    patternLoopInjectCount,
    agentLoopDecisionCount,
    MAX_AGENT_LOOP_DECISIONS,
    _naturalCeiling,
    _ceilingTaskType,
    _ceilingSize,
    textToolReSteerCount,
    MAX_TEXT_TOOL_RESTEER,
    turnStartMs,
    _debugOn,
    _debugTurnId,
    _pilEnrichmentDeltaSnapshot,
    isChitchat,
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
  let toolLimitAutoRecoverCount = 0;
  const TOOL_LIMIT_AUTO_RECOVER_CAP = getToolLimitAutoRecoverCap();
  // Convene-council loop guard. The agent may convene the council at most once
  // per turn — a second convene_council call in the SAME turn does NOT re-run a
  // full (5-10min) council; instead its tool-result is a non-binding suggestion
  // to USE the synthesis already above (respond, or ask_user). Turn-scoped (not
  // per-stream-attempt) so a `continue` restart cannot reset it. Live-caught:
  // the model looped convene→synthesis→convene, burning a second council.
  let conveneRunsThisTurn = 0;
  // A new provider attempt rebuilds tools; keep expensive review allowance
  // outside that loop just like the convene-council request counter.
  const planReviewBudget = deps.planReviewBudget ?? createPlanReviewBudget();
  // Unlike the interactive soft cap, an explicit headless limit survives
  // new stream attempts and includes tool-free answer synthesis.
  let remainingMainSteps = deps.explicitStepLimit ?? Infinity;
  const explicitLimitNotice = `\n\n[Stopped at --max-tool-rounds ${deps.explicitStepLimit}. Completed tool results are retained.]\n`;
  const COUNCIL_MAX_CONVENES_PER_TURN = (() => {
    const raw = Number.parseInt(process.env.MUONROI_MAX_CONVENES_PER_TURN ?? "", 10);
    return Number.isFinite(raw) && raw >= 1 ? raw : 1;
  })();
  let stallTriggered = false;
  // Time-to-first-byte stall RE-PROMPT: some providers (observed:
  // xai/grok-build-0.1) accept the request then never send the first byte —
  // a single wedged socket, not a down backend, so a fresh request usually
  // goes through. When the watchdog fires with ZERO chunks received this
  // attempt, we re-issue the SAME request up to `maxStallRetries` times
  // (loop-persistent counter). Gated on zero-chunks so it can NEVER restart a
  // turn that already ran tools or emitted text — those go to the partial-
  // answer rescue path instead. maxStallRetries = 0 restores legacy behaviour.
  let stallRetryCount = 0;
  const maxStallRetries = getProviderStallRetries();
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
  let midLoopStallRetryCount = 0;
  // Output-limit continuation counter (turn-scoped, so a `continue
  // streamAttempt` cannot reset it). A stream attempt that ends with
  // finishReason "length" re-runs with a "continue from where you stopped"
  // message at most this many times; past the cap the reply gets a visible
  // cut-off notice instead. See output-limit-continuation.ts.
  let outputLimitContinuations = 0;
  // Session81: a failed text-only synthesis must not silently finish the task.
  // One tool-enabled continuation may repair a typed markup failure; never
  // execute the suppressed command or reset the remaining step budget.
  let emptyFinalRecoveries = 0;
  let emptyFinalSpentSteps = 0;
  const outputLimitContinuationCap = getOutputLimitContinuationCap();

  // F3c — per-turn LLM call cap: counts every streamText() invocation
  // (tool round-trip, stall re-prompt, stream retry) and hard-aborts
  // the turn when exceeded.  Prevents the session 526a83cf22df pattern
  // where 3 user messages burnt 82% of 2.44M tokens in 36 LLM calls.
  let llmCallsThisTurn = 0;

  // Reactive delegation signal: reference to the top-level cap's live state so
  // this turn's cumulative tool-output load can be reported to the Agent at
  // turn end (drives next-turn sub-session escalation). See reactive-delegation.ts.
  // Typed as the full cap state (not just `{cumulative}`) because the B4
  // compactor also has to invalidate the cap's dedup ledger for results it
  // elides — a pointer at an elided payload is the dead-pointer loop.
  let _topLevelCapState: SubAgentCapState | null = null;

  // Live-queue steering: messages the user typed mid-turn are drained at a
  // prepareStep boundary and accumulated here, then re-appended (deduped) to
  // the messages returned for each subsequent step. Loop-persistent so they
  // survive a stall-reprompt restart of streamText. NOT pushed into
  // deps.messages in v1 — model-context only; the assistant response captures
  // the steering effect and is persisted via appendCompletedTurn.
  const pendingSteers: ModelMessage[] = [];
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
        runtime,
        modelInfo,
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

  try {
    streamAttempt: while (true) {
      if (remainingMainSteps === 0) {
        yield { type: "content", content: explicitLimitNotice };
        yield { type: "done" };
        return;
      }
      // SAMR Phase 2: switch to fast model for tool-execution steps
      if (stepRouterPhase === "phase2" && phase2Runtime) {
        runtime = phase2Runtime;
        modelInfo = runtime.modelInfo;
      }

      deps.setCompactedThisTurn(false);
      let assistantText = "";
      // Count of stream parts received in THIS attempt. Stays 0 only when the
      // provider never sent a first byte → the safe-to-re-prompt stall case.
      let chunksThisAttempt = 0;
      // Count of stream parts received since the last step boundary (reset in
      // prepareStep). Distinguishes a mid-loop dead socket (a single step's
      // request got zero bytes while every prior step completed) from a stall
      // that interrupted text mid-generation. See shouldContinueAfterMidLoopStall.
      let chunksThisStep = 0;
      let completedStepMessages: ModelMessage[] = [];
      // SDK onStepFinish can precede consumption/persistence of fullStream tool-call chunks.
      // Only a completed result from an exposed native Flow tool establishes ownership here.
      let currentTurnFlowUsed = false;
      // Same owned-scope facts the per-step completion guidance shows; context_load consults them
      // before accepting root_status="complete" (session 4edc02516a92 seq 680 claimed done; its plan dir has no VERIFY.md).
      taskContext.completionFacts = () =>
        ownedCompletionScope(deps.bash.getCwd(), deps.session?.id, deps.executionRole, currentTurnFlowUsed);
      // Host-measured deliverable requirements (commits the goal asked for, tracked files, fidelity probe).
      taskContext.deliverableRefusals = async () => (await deps.deliverableReport?.())?.refusals ?? [];
      // Decide whether a fired stall watchdog should re-prompt (re-issue the
      // same request) instead of falling through to rescue/error. Returns the
      // backoff ms to wait before re-issuing, or null to NOT re-prompt. Reads
      // the live per-attempt locals; safe to call only when stallTriggered.
      const planStallReprompt = (): number | null => {
        if (
          !shouldRepromptStall({
            stallTriggered,
            stallRetryCount,
            maxStallRetries,
            chunksThisAttempt,
            assistantTextEmpty: assistantText.trim() === "",
            aborted: signal.aborted,
          })
        ) {
          return null;
        }
        stallRetryCount++;
        const backoffMs = stallRepromptBackoffMs(stallRetryCount);
        try {
          const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
            | { emitEvent: (e: unknown) => void }
            | undefined;
          _ar?.emitEvent({
            t: "event",
            kind: "stream-retry",
            attempt: stallRetryCount,
            maxAttempts: maxStallRetries + 1,
            errorName: "TimeoutError",
            errorMessage: "provider-stall (no first byte) — re-prompting",
            nextDelayMs: backoffMs,
          });
          _ar?.emitEvent({
            t: "event",
            kind: "toast",
            level: "warning",
            text: `Model stalled — re-prompting (attempt ${stallRetryCount}/${maxStallRetries})…`,
          });
        } catch (emitErr) {
          logger.error("orchestrator", "stall-reprompt telemetry failed", { error: emitErr });
        }
        try {
          if (deps.session) {
            logInteraction(deps.session.id, "stream_retry", {
              data: {
                attempt: stallRetryCount,
                maxAttempts: maxStallRetries + 1,
                errorName: "provider-stall",
                errorMessage: "no first byte within stall timeout — re-prompted",
                nextDelayMs: backoffMs,
              },
            });
          }
        } catch (logErr) {
          logger.error("orchestrator", "stall-reprompt log failed", { error: logErr });
        }
        return backoffMs;
      };
      // Tracks where `assistantText` was at the previous step boundary so
      // `onStepFinish` can compute the text emitted within the just-finished
      // step (input to the self-repetition detector).
      let _assistantTextAtLastStep = 0;
      let reasoningPreview = "";
      let encryptedReasoningHidden = false;
      let streamOk = false;
      let retryEmptyFinal = false;
      // Call(s) recoverable from the markup the tool-markup guard suppressed in a text-only
      // synthesis (session 7f24048ad75d 04:04:24: a whole `task` call arrived as text).
      let suppressedMarkupIntent = "";
      let finalAnswerFailed = false;
      let closeMcp: (() => Promise<void>) | undefined;
      let disposeProviderWatchdog: (() => void) | undefined;
      let stepNumber = -1;
      const activeToolCalls: ToolCall[] = [];
      const ownedToolActivities = new Set<number>();
      let stallErrorMessage = STALL_ERROR_MESSAGE;
      let toolActivityExpired = false;
      // Capped digest of tool outputs gathered this attempt — fuels the
      // best-effort answer rescue if the stream stalls mid-turn (see
      // stall-rescue.ts). Reset per attempt; only the most recent results win.
      const turnToolResults: StallToolResult[] = [];
      // SAMR: track whether Phase 1 produced tool calls
      let phase1HadToolCalls = false;
      let _pendingStructuredResponse: { taskType: string; data: Record<string, unknown> } | null = null;
      let _pendingStructuredResponseLen = -1;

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
        const contextWindow = effectiveCompactionWindowTokens(modelInfo?.contextWindow || 0, isSubSession);

        const settings = attemptedOverflowRecovery
          ? relaxCompactionSettings(deps.getCompactionSettings(contextWindow))
          : deps.getCompactionSettings(contextWindow);
        if (contextWindow) {
          await deps.compactForContext(provider, system, contextWindow, signal, settings, attemptedOverflowRecovery);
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
          const noWindowNotice = takeNoAutoCompactionNotice(modelInfo);
          if (noWindowNotice) yield { type: "toast", toastLevel: "warn", content: noWindowNotice };
        }

        // Vision-tool gate: for vision-proxy (text-only) models the registry
        // adds 3 image tools (~500-700 tok) on every turn. Drop them when the
        // turn has no plausible image involvement. Bias is KEEP — retained on
        // any image signal, attachment, cached image, or prior-tool turn.
        const includeVisionTools = visionToolsNeeded({
          userMessage,
          messages: deps.messages as unknown[],
          cachedImageCount: listCachedImages().length,
          priorTurnHadTools: (deps.messages as ReadonlyArray<{ role?: string }>).some((m) => m?.role === "tool"),
        });
        const depthTier =
          (pilCtx as { modelDepthTier?: "quick" | "standard" | "heavy" | null }).modelDepthTier ??
          ((pilCtx as { complexityTier?: string | null }).complexityTier as
            | "quick"
            | "standard"
            | "heavy"
            | undefined) ??
          "standard";
        // task/delegate modelId enum = the live worker inventory. Stable across steps unless a
        // worker model is refused mid-session (recordModelRejection), which drops that id from the
        // enum: one deliberate schema change per refusal, so the model stops choosing it.
        const workerModelIds =
          deps.executionRole === "orchestrator" ? await liveWorkerModelIds(deps.providerId, deps.modelId) : undefined;
        const baseToolsRaw = createBuiltinTools(deps.bash, deps.mode, {
          planReviewBudget,
          executionRole: deps.executionRole,
          // Offer `endTurn` only where the host will honour it: a wake-poll agent
          // with the feature and auto-wake both on.
          hasWakePoll: deps.hasWakePoll === true && isEndTurnAfterDispatchEnabled() && isBackgroundAutoWakeEnabled(),
          credentialedProvider: deps.providerId,
          workerModelIds,
          orchestratorModelId: deps.modelId,
          taskContext,
          runTask: (request, abortSignal) => deps.runTask(request, combineAbortSignals(signal, abortSignal)),
          runDelegation: (request, abortSignal) =>
            deps.runDelegation(request, combineAbortSignals(signal, abortSignal)),
          readDelegation: (id, artifact) => deps.readDelegation(id, artifact),
          sendDelegation: deps.sendDelegation,
          acceptDelegation: deps.acceptDelegation,
          startCouncil: deps.startCouncil,
          startPlanReview: deps.startPlanReview,
          readPlanReview: deps.readPlanReview,
          verifyWorkerEvidence: deps.verifyWorkerEvidence,
          deliverableReport: deps.deliverableReport,
          listDelegations: () => deps.listDelegations(),
          killDelegation: (id) => deps.killDelegation(id),
          modelId: turnModelId,
          depthTier,
          sessionId: deps.session?.id,
          includeVisionTools,
          consultParentSession: deps.consultParentSession,
          // Register convene_council only when the council is actually usable
          // for this session (enough configured roles) — else the model could
          // call a council that can't convene.
          councilConfigured,
          readPilContext: args.pilSupplement ? () => args.pilSupplement.read() : undefined,
          askUser: deps.askUser,
          resolveAskUserJobTitle: deps.resolveAskUserJobTitle,
          enterIdeal: deps.enterIdeal,
          runDebate: (topic: string, abortSignal?: AbortSignal, synthesisOutputContract?: string) =>
            runWorkflowReviewCouncil(
              deps,
              topic,
              combineAbortSignals(signal, abortSignal),
              abortSignal,
              synthesisOutputContract,
            ),
        });
        // Top-level cumulative cap state. We accumulate the raw tool set
        // (base + MCP + PIL response tools) across the assembly below,
        // then apply the cap once. Tier ratios are looser than the
        // sub-agent cap (50%/80%) so casual single-tool turns are not
        // trimmed. See sub-agent-cap.ts.
        // Chitchat: drop builtin tools too (not just MCP). A 1-word greeting
        // never needs bash/read_file/edit_file/grep — those schemas alone
        // cost ~1.5K input tokens on this CLI. Falls back to baseTools for
        // every non-chitchat turn (PIL gates conservatively).
        //
        // BUG-A guard — when prior turns already issued tool_calls (their
        // results still live in the messages history), DROPPING tools on a
        // continuation chitchat ("tiếp tục" / "continue") causes two
        // failures: (1) DeepSeek goes into native DSML markup fallback
        // because it sees tool-call history but no schema (visible in
        // sessions 002df4014cb4 + fc19b4daee20); (2) the agent has no way
        // to actually CONTINUE the prior task — the user's clear intent.
        // Detect prior-tool-context and keep the base tool set in that
        // case. The 1.5K token saving for true greetings (no prior tool
        // history) is preserved.
        const turnCaps = getProviderCapabilities(requireRuntimeProvider(runtime));
        const _priorTurnHadTools = (deps.messages as ReadonlyArray<{ role?: string }>).some((m) => m?.role === "tool");
        // Direct-answer mode: purely informational Q&A (no code changes).
        // Strip write tools (bash, edit_file, write_file) AND skip MCP;
        // only readonly tools remain (read_file, grep, ee_query, etc.).
        const isDirectAnswer = (pilCtx as { directAnswer?: boolean }).directAnswer === true;
        // Parity fix (G2): a project's own AGENTS.md/CLAUDE.md may require a
        // tool call unconditionally at session start (e.g. FRAMEWORK.md's
        // "ON SESSION START: run bash shipd-verify/briefing.sh") regardless
        // of how trivial the user's own first message looks ("xin chào"
        // classifies as chitchat/DIRECT_ANSWER every time). Measured live
        // (session 08a9c9a84990): the chitchat branch below gave the turn
        // ZERO tools, the model tried to honor the project instruction
        // anyway, and — having no tool schema to call — emitted raw native
        // tool-call markup as its entire answer (caught, but not usefully
        // recovered, by tool-markup-guard.ts's leak detector). The existing
        // BUG-A guard above already carves an exception into this same
        // ternary for "prior turns had tools"; this is the analogous
        // exception for "first turn, and the project might need one; give
        // it the full tool set rather than guessing which subset". Bounded
        // to the FIRST turn only (`_userTurnCount <= 1`, mirroring the
        // `turnIndex` computed the same way in message-processor.ts) so
        // this never re-widens tools on an ordinary later chitchat turn —
        // the existing token-saving intent is unaffected past turn 1.
        //
        // Round 2 (G2 MEDIUM scope): giving the full tool set to ANY project
        // that merely HAS an instructions file was itself a cost/latency
        // change for every user of this CLI, most of whom have no
        // session-start-script requirement. Made explicit opt-in —
        // `isFirstTurnToolsEnabledByProject()` reads the project's own
        // `.muonroi-cli/settings.json` `firstTurnTools: true`, mirroring
        // `isModelPinnedByProject()`'s pattern — instead of firing on the
        // mere presence of AGENTS.md/CLAUDE.md.
        const _userTurnCount = (deps.messages as ReadonlyArray<{ role?: string }>).filter(
          (m) => m?.role === "user",
        ).length;
        const _isFirstTurn = _userTurnCount <= 1;
        const _firstTurnToolsEnabled = _isFirstTurn && isFirstTurnToolsEnabledByProject();
        let rawToolSet: ToolSet =
          deps.executionRole === "orchestrator"
            ? { ...baseToolsRaw }
            : selectRawToolSet({
                baseTools: baseToolsRaw,
                supportsClientTools: turnCaps.supportsClientTools(runtime.modelInfo),
                firstTurnToolsEnabled: _firstTurnToolsEnabled,
                isChitchat,
                isDirectAnswer,
                priorTurnHadTools: _priorTurnHadTools,
              });
        // MCP skip: chitchat / direct-answer / greeting inputs don't need 7 MCP servers'
        // worth of tool schemas (~20K input tokens). PIL Layer 1 already
        // gates this conservatively (≤10 chars + ≤2 words OR brain "none").
        if (
          deps.executionRole !== "orchestrator" &&
          deps.mode === "agent" &&
          (!isChitchat || _priorTurnHadTools) &&
          !isDirectAnswer &&
          turnCaps.supportsClientTools(runtime.modelInfo)
        ) {
          // Smart MCP filter: drop OPTIONAL MCP servers whose category the
          // current message gives no signal for. Browser/vision servers
          // (Playwright/Chrome/Figma/Canva) skip unless the message touches a
          // page; docs/web servers (context7/fetch) skip unless the message
          // looks like an external lookup. Each MCP contributes 8-15 tools at
          // ~150 tok each, so local code work — the majority of turns — saves
          // ~13K input tokens it would otherwise pay every turn. Domain
          // servers (filesystem/tools/harness) always pass through. Logic is
          // a pure helper (src/mcp/smart-filter.ts) so it is unit-tested.
          // Override with MUONROI_DISABLE_SMART_MCP=1.
          const filteredServers = filterMcpServersByMessage(loadMcpServers(), userMessage, {
            disabled: process.env.MUONROI_DISABLE_SMART_MCP === "1",
          });
          // Ecosystem question → muonroi-docs is the authoritative source the
          // agent is nudged to consult FIRST. Wait for it specifically beyond the
          // normal deadline so a cold first-connect lands THIS turn instead of
          // "ready next turn" (session 584ba476c07a: first ecosystem question
          // missed docs while warming → agent guessed from local files).
          const criticalServerIds = mentionsEcosystemScope(userMessage)
            ? filteredServers.filter((s) => /(^|[-_])docs([-_]|$)/.test(s.id) && /muonroi/i.test(s.id)).map((s) => s.id)
            : undefined;
          // MCP non-blocking: acquireMcpTools self-bounds — it connects servers
          // in parallel and returns PARTIAL results at its internal deadline
          // (fast/cached servers included; slow first-connects reported in
          // .errors and available next turn). Clients are POOLED across turns
          // (client-pool.ts), so a server cold-spawns at most once per session
          // instead of every turn. No outer race: the old race discarded the
          // WHOLE bundle on timeout (Phase 1c — session f6f7881a5fae).
          let mcpBundle: any = null;
          try {
            mcpBundle = await acquireMcpTools(filteredServers, {
              onOAuthRequired: (_serverId, url) => {
                // Server-supplied URL is untrusted — openUrl validates the
                // scheme and spawns via execFile (no shell), closing the
                // command-injection vector the old exec() opener had.
                openUrl(url);
              },
              ...(criticalServerIds && criticalServerIds.length > 0 ? { criticalServerIds } : {}),
            });
          } catch (err) {
            logger.error("mcp", "buildMcpToolSet failed, proceeding with builtins only", { error: err });
          }
          if (mcpBundle) {
            closeMcp = mcpBundle.close;
            // Surface enabled-but-keyless servers to the TUI's inline fix card.
            // The bus dedupes per server per session, so re-publishing every
            // turn is a no-op after the first announcement.
            if (Array.isArray(mcpBundle.needsKey) && mcpBundle.needsKey.length > 0) {
              publishNeedsKey(mcpBundle.needsKey);
            }
            // Drop filesystem-MCP read/write/edit tools that duplicate the
            // first-class builtin file tools. Without this, models re-read the
            // SAME file via both `read_file` and `mcp_filesystem__read_text_file`
            // (live grok session f5dfab0ce0ca: a 772-line file read 6×), wasting
            // ~150 tok/schema PLUS re-injecting whole files into context. The
            // builtins are strictly better (read-before-write, LSP, CRLF match,
            // dedup/read-budget wrappers). Non-duplicate fs tools are untouched.
            const _builtinToolNames = new Set(Object.keys(rawToolSet));
            const { tools: _dedupedMcpTools, dropped: _droppedFsMcp } = dropRedundantFsMcpTools(
              mcpBundle.tools,
              _builtinToolNames,
            );
            rawToolSet = { ...rawToolSet, ..._dedupedMcpTools };
            // muonroi-tools is THIS CLI: every tool it exposes (ee_query,
            // ee_feedback, ee_health, usage_forensics, lsp_query, setup_guide,
            // selfverify_*) is now a NATIVE in-process builtin (src/tools/
            // native-tools.ts) — strictly better (no subprocess, no cold-start).
            // If an external/legacy config still self-spawns muonroi-tools, drop
            // any MCP twin whose native equivalent is present so the model never
            // sees two interchangeable copies. (The CLI no longer self-spawns it
            // by default — see auto-setup.ts.)
            for (const key of Object.keys(rawToolSet)) {
              const twin = key.match(/^mcp_muonroi-tools__(.+)$/);
              // ee_health folded into native ee_query(action="health").
              if (twin && (rawToolSet[twin[1]!] || (twin[1] === "ee_health" && rawToolSet.ee_query)))
                delete rawToolSet[key];
            }
            if (_droppedFsMcp.length > 0 && deps.session) {
              try {
                logInteraction(deps.session.id, "routing", {
                  model: turnModelId,
                  data: { droppedRedundantFsMcp: _droppedFsMcp },
                });
              } catch (err) {
                // Intentional ignore: telemetry must never break the turn; logged at debug.
                logTelemetryFailure("routing", err);
              }
            }
            if (mcpBundle.errors.length > 0) {
              // A pooled server that is still cold-starting is NOT "unavailable"
              // — it's warming up and will be ready next turn. Only surface
              // GENUINE failures as "unavailable"; show warming servers as a
              // soft, non-alarming note (and only the first time, since the
              // pool connects them in the background).
              const warming = mcpBundle.errors.filter((e: string) => /still connecting/.test(e));
              const failed = mcpBundle.errors.filter((e: string) => !/still connecting/.test(e));
              if (failed.length > 0) {
                yield { type: "content", content: `MCP unavailable: ${failed.join(" | ")}\n\n` };
              }
              if (warming.length > 0) {
                const names = warming.map((e: string) => e.split(":")[0]).join(", ");
                yield { type: "content", content: `MCP warming up (${names}) — ready from the next turn.\n\n` };
              }
            }
          }
        }

        // PIL response tools: inject structured output tool when taskType detected
        if (_hasResponseTools && turnCaps.supportsClientTools(runtime.modelInfo)) {
          rawToolSet = { ...rawToolSet, ..._pilResponseTools };
          captureToolSchemas(_pilResponseTools);
        }

        // Publish the assembled set so `list_tools` / `describe_tool` can see the
        // MCP tools too. They close over createBuiltinTools' local object, which
        // is built before any MCP server connects and is REPLACED (not mutated)
        // by the spread merges above - so without this both answered as if no
        // mcp_* tool existed. See setLiveToolSet in src/tools/registry.ts.
        rawToolSet = filterExecutionTools(rawToolSet, baseToolsRaw, deps.executionRole ?? "worker");
        setLiveToolSet(rawToolSet);
        const pipeline = buildTurnToolPipeline(rawToolSet, {
          capOptions: {
            maxCumulativeChars: getTopLevelToolBudgetChars(deps.maxToolRounds, contextWindow),
            midTierRatio: 0.5,
            highTierRatio: 0.8,
            label: "top-level",
          },
          dedup: deps.crossTurnDedup,
          readBudget: deps.readBudget,
        });
        // Expose the cap state so the reactive-delegation signal can read this
        // turn's cumulative tool load at turn end (see report at success exit).
        _topLevelCapState = pipeline.capState;
        const tools: ToolSet = pipeline.tools;

        // Wrap non-read-only tools in a turn-scoped mutex to prevent race conditions during parallel execution.
        const writeMutex = new SimpleMutex();
        const READ_ONLY_TOOLS = new Set([
          ...WORKFLOW_READ_ONLY_TOOLS,
          "read_file",
          "grep",
          "bash_output_get",
          "process_list",
          "delegation_read",
          "delegation_ack",
          "delegation_list",
          "delegate",
          "ask_user",
          "delegation_kill",
          "ee_query",
          "ee_health",
          "usage_forensics",
          "lsp_query",
          "setup_guide",
          "convene_council",
          "read_pil_context",
          "selfverify_status",
          "selfverify_result",
          "selfverify_list",
          "list_vision_cache",
          "ee_feedback",
          "ee_write",
        ]);

        /**
         * Tools that perform mutations (writes, edits, side-effects).
         * MUTATION_TOOLS are read from this set to route them through the mutation
         * gate and prevent accidental execution when FLOW hard gate is active.
         * Registration: add the tool name string to this set and ensure the tool
         * itself is wired in the tool assembly step.
         */
        const MUTATION_TOOLS = new Set(["lsp_mutation_preview"]);

        // Task 8: native FLOW mutation gate. Read once per turn (not per call) since
        // hardGateEnabled/directAnswer don't change mid-turn; the gate itself
        // re-reads STATE.md per call (cheap fs read) so it stays live if the
        // model advances phase/verdict mid-turn via flow_* tools.
        const flowHardGateEnabled = isFlowHardGateEnabled();
        const flowDirectAnswer = (pilCtx as { directAnswer?: boolean }).directAnswer;

        for (const name of Object.keys(tools)) {
          const tool = tools[name];
          if (!tool || typeof tool.execute !== "function") continue;
          // Safe mode asks before main's own direct reads. The ask happens INSIDE
          // execute (host-owned, see tool-approval.ts), never via the SDK's
          // needsApproval: an SDK approval pauses the loop and this host cannot
          // resume it, so any SDK policy present is folded into the same gate.
          const sdkApprovalPolicy = tool.needsApproval;
          // skill_create writes a file, so safe mode asks for it in every role
          // that can see it (workers never receive it).
          const mainReadNeedsApproval =
            deps.permissionMode === "safe" &&
            ((deps.executionRole === "orchestrator" && (name === "read_file" || name === "grep")) ||
              name === "skill_create");
          tool.needsApproval = false;
          const originalExecute = tool.execute;
          // Read-only tools skip the mutation gate and the write mutex, but ALL
          // tools get a breadcrumb: a freeze can start under any of them, and a
          // block report that cannot name a suspect is much weaker evidence.
          const guarded = !READ_ONLY_TOOLS.has(name) && !name.startsWith("respond_");
          tool.execute = async (input: any, context: any) => {
            // Never cleared, only overwritten — a block often starts just AFTER
            // a tool returns (the 2026-07-16 freeze began on the tick after a
            // bash result), so "after:bash" is exactly the clue we want. Also
            // why this is not a stack: with parallel tool calls, last-writer-
            // wins is the honest summary; the CPU profile is the real evidence.
            setLoopBreadcrumb(`tool:${name}`);
            let mustAsk = mainReadNeedsApproval;
            if (!mustAsk && typeof sdkApprovalPolicy === "function") {
              mustAsk =
                (await sdkApprovalPolicy.call(tool, input, {
                  toolCallId: context?.toolCallId,
                  messages: context?.messages ?? [],
                  experimental_context: context?.experimental_context,
                })) === true;
            } else if (!mustAsk) {
              mustAsk = sdkApprovalPolicy === true;
            }
            if (mustAsk) {
              // Waits on a human — outside the tool-activity window below, whose
              // deadline is for work; askToolApproval holds the watchdogs itself.
              const verdict: ToolApprovalVerdict = deps.askToolApproval
                ? await deps.askToolApproval(
                    buildToolApprovalInfo(name, input, context?.toolCallId),
                    combineAbortSignals(signal, context?.abortSignal),
                  )
                : "no-approver";
              if (verdict !== "allow") return toolApprovalDeniedResult(name, verdict);
            }
            // Tell the top-level turn watchdog this turn is WORKING, not hung,
            // for as long as this call stays inside its own declared deadline.
            // Without it a single long tool call (session 708f0fc4ac8b ran
            // `bun test` with timeout=120000 against a 120s turn-idle window)
            // trips the idle timer and a healthy turn is killed as hung.
            const activityId = beginToolActivity((input as { timeout?: number } | undefined)?.timeout);
            ownedToolActivities.add(activityId);
            return await withToolActivity(activityId, async () => {
              try {
                if (!guarded) return await originalExecute(input, context);
                const gate = evaluateMutationGate(deps.bash.getCwd(), {
                  toolName: name,
                  hardGateEnabled: flowHardGateEnabled,
                  directAnswer: flowDirectAnswer,
                  input,
                });
                if (gate.blocked) {
                  // Return the SAME shape the wrapped tool returns — a string. The
                  // guarded tools (write_file/edit_file/bash/…) all resolve to a
                  // string via formatResult, and the AI SDK feeds `execute`'s return
                  // value straight back as the tool-result the model reads. Returning
                  // a `{success,output,error}` object here made that value serialize
                  // to EMPTY: the gate still prevented the write (verified: target
                  // file absent), but the model was told nothing, so it could not act
                  // on "call flow_status → flow_discuss → flow_plan → flow_plan_review"
                  // and just saw a blank result. Measured in flow-hard-gate: round 2's
                  // tool-result value was "\n\n[step 1 mirror] …" — only the
                  // convergence-mirror note appended to an empty string.
                  return gate.reason;
                }
                return await writeMutex.run(() => originalExecute(input, context));
              } finally {
                endToolActivity(activityId);
                ownedToolActivities.delete(activityId);
                setLoopBreadcrumb(`after-tool:${name}`);
              }
            });
          };
        }

        captureToolSchemas(tools);
        let responseToolCalled = false;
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
        _pendingStructuredResponse = null;
        _pendingStructuredResponseLen = -1;
        let _responseToolEmitCount = 0;

        // G3: providerOptions assembly is owned by the capability layer
        // (src/providers/capabilities.ts). buildTurnProviderOptions feeds
        // sessionId in so openai.promptCacheKey is derived per turn.
        // The task-type-driven anthropic.thinking budget override stays
        // here because it depends on PIL task context, not provider quirks.
        // biome-ignore lint/suspicious/noExplicitAny: matches RuntimeResult.providerOptions shape (any) used downstream
        const baseProviderOpts: any = buildTurnProviderOptions(runtime, { sessionId: deps.session?.id }) ?? {};
        const providerOpts =
          deps.executionRole !== "orchestrator" &&
          runtime.modelInfo?.reasoning &&
          runtime.modelInfo?.provider === "anthropic"
            ? {
                ...baseProviderOpts,
                anthropic: {
                  ...(baseProviderOpts.anthropic ?? {}),
                  thinking: {
                    type: "enabled" as const,
                    budgetTokens:
                      taskTypeToReasoningEffort(pilCtx.taskType) === "high"
                        ? 32_768
                        : taskTypeToReasoningEffort(pilCtx.taskType) === "medium"
                          ? 8_192
                          : 2_048,
                  },
                },
              }
            : baseProviderOpts;
        // Use catalog's thinkingType field instead of regex matching.
        // providerOpts is loosely typed (Record<string, unknown>) after the
        // g1 capability refactor — narrow with a local typed view.
        const thinkingModelInfo = getModelInfo(runtime.modelId);
        const providerOptsAnyView = providerOpts as {
          anthropic?: { thinking?: { type?: string } };
        };
        if (
          providerOptsAnyView.anthropic?.thinking?.type === "enabled" &&
          thinkingModelInfo?.thinkingType === "adaptive"
        ) {
          providerOptsAnyView.anthropic.thinking = { type: "adaptive" as unknown as "enabled" };
        }

        // OpenAI api-key path: `store: true` is seeded by OpenAIStrategy
        // via factory.defaultProviderOptions (Phase 12.2-G4 migration).
        // OAuth backend (ChatGPT Codex) overrides with `store: false` via
        // the auth registry. Both flow through resolveModelRuntime →
        // runtime.providerOptions → buildTurnProviderOptions and arrive
        // here merged into providerOpts.openai.
        // The G1 maxOutputTokens drop is applied by resolveMaxOutputTokensParam
        // (which delegates to shouldDropParam) at the streamText call below.

        // Tier-aware behavioural suffix. Cheap models (DeepSeek V4 Flash etc.)
        // ignore well-worded tool descriptions but DO adopt instructions when
        // surfaced in the system prompt. Smart models don't need this — gated
        // by `modelInfo.tier === "fast"`. See cheap-model-playbook.ts for
        // motivation + escape hatch (MUONROI_DISABLE_CHEAP_MODEL_PLAYBOOK=1).
        // Fast-tier steering, front-loaded for primacy: task convergence
        // workbook (anti-ramble — cuts tool-call count, the dominant
        // cheap-model cost) layered UNDER the tool-use playbook so the
        // CRITICAL tool rules stay at the very front. Both fixed per turn, so
        // they stay inside the cached prefix.
        // F3c — tool-turn: use reduced system prompt (skip
        // native-capabilities + skills already shown in first call).
        const activeSystem = llmCallsThisTurn > 0 && toolTurnSystem ? toolTurnSystem : system;
        const activeParts = llmCallsThisTurn > 0 && toolTurnSystem ? (args.toolTurnParts ?? systemParts) : systemParts;
        const systemWithWorkbook =
          deps.executionRole !== "orchestrator" && shouldInjectCheapModelWorkbook(runtime.modelInfo)
            ? injectCheapModelWorkbook(activeSystem, pilCtx.taskType)
            : activeSystem;
        const systemWithPlaybook =
          deps.executionRole !== "orchestrator" && shouldInjectCheapModelPlaybook(runtime.modelInfo)
            ? injectCheapModelPlaybook(systemWithWorkbook)
            : systemWithWorkbook;
        // A2: front-load a one-line shell/env directive for fast-tier models.
        // The authoritative ENVIRONMENT block already states OS/shell/cwd in
        // the prompt body, but budget models underweight non-front-loaded
        // rules — so echo the correct-syntax line at the very front. Derived
        // from resolveShell({}) (same source as buildEnvironmentBlock) so it
        // is always accurate to the actual shell the bash tool will spawn.
        // Gated to fast tier, so the claude branch below still sees `system`.
        const systemWithShell =
          deps.executionRole !== "orchestrator" && shouldInjectCheapModelPlaybook(runtime.modelInfo)
            ? injectCheapModelShellDirective(
                systemWithPlaybook,
                cheapModelShellLine(resolveShell({}).kind, process.platform),
              )
            : systemWithPlaybook;

        // Append the LIVE MCP tool roster so the agent calls connected MCP
        // tools by their exact mcp_<server>__<tool> name instead of shelling
        // out (session f6f7881a5fae). Built from the FINAL toolset for this
        // iteration (post smart-filter + fs-dedup), so it never names a tool
        // the model can't actually call. Dynamic per turn → must live OUTSIDE
        // the cached staticPrefix; for claude it lands in the second
        // (non-cached) system message via the slice below.
        const mcpCapabilityBlock = buildMcpCapabilityBlock(Object.keys(tools));
        const capabilitySystem = mcpCapabilityBlock ? `${systemWithShell}${mcpCapabilityBlock}` : systemWithShell;
        // The static prefix already carries the contract on non-chitchat
        // orchestrator turns; appending it again re-sent ~10k chars per call
        // (sessions 4edc02516a92 / 8a5bd89c2be0, systemContractChars=10104).
        const systemWithCaps = withOrchestratorContract(capabilitySystem, deps.executionRole);

        // Task 3 — non-Claude prompt-cache prefix stability. On non-Claude the
        // system is a single string; per-turn-dynamic content (dynamicSuffix +
        // PIL suffix + MCP roster) that sits AFTER the byte-stable staticPrefix
        // but BEFORE the conversation shifts the cached prefix and nukes the
        // cache on PIL-active turns (session 47a774d272da: pil_active=1 ⟺
        // cache_read=0). We keep the front byte-stable and relocate the dynamic
        // tail into the trailing user message (variant b) — NOT a mid-conversation
        // system-role message, which OpenAI-compatible providers (DeepSeek/GLM)
        // do not reliably accept. Claude keeps its untouched two-block split.
        const _isClaudeModel = runtime.modelId.startsWith("claude");
        const { front: _nonClaudeFront, dynamicTail: _nonClaudeDynamicTail } = _isClaudeModel
          ? { front: systemWithCaps, dynamicTail: "" }
          : splitFrontAndDynamicTail({
              modelId: runtime.modelId,
              systemWithCaps,
              staticPrefix: activeParts.staticPrefix,
            });
        // Only relocate when the enriched user message is actually present to
        // receive the tail; otherwise fall back to the original single string so
        // no instruction content is dropped.
        const _willFoldDynamicTail =
          !_isClaudeModel &&
          _nonClaudeDynamicTail.trim().length > 0 &&
          (deps.messages as unknown[]).includes(userModelMessage);

        if (process.env.MUONROI_DEBUG_CACHE_PREFIX === "1") {
          try {
            console.error(
              `[cache-prefix] model=${runtime.modelId} staticPrefixLen=${activeParts.staticPrefix.length} ` +
                `frontLen=${_nonClaudeFront.length} dynTailLen=${_nonClaudeDynamicTail.length} ` +
                `fold=${_willFoldDynamicTail} msgCount=${(deps.messages as unknown[]).length}`,
            );
          } catch (err) {
            console.error(`[cache-prefix] log failed: ${(err as Error)?.message}`);
          }
        }

        const systemForModel = _isClaudeModel
          ? [
              {
                role: "system" as const,
                content: activeParts.staticPrefix,
                providerOptions: { anthropic: { cacheControl: { type: "ephemeral" as const } } },
              },
              {
                role: "system" as const,
                content: systemWithCaps.slice(activeParts.staticPrefix.length),
              },
            ]
          : _willFoldDynamicTail
            ? _nonClaudeFront
            : systemWithCaps;

        const measurePrompt = await createPromptMeasurer(systemForModel, tools);
        const turnMaxOutputTokensParam = resolveMaxOutputTokensParam(runtime, resolveTurnMaxOutputTokens(pilCtx));
        const capturePromptBreakdown = (messages: readonly ModelMessage[], stepNumber?: number) => {
          const measured = {
            ...measurePrompt(messages),
            ...activeParts.components,
            ...taskContext.measurements(messages, deps.executionRole),
            requestHistoryReusedChars: historyReplayRestored ? 0 : (historyReplay?.savedChars ?? 0),
          };
          deps.setLastPromptBreakdown({
            ...measured,
            staticPrefixChars: activeParts.staticPrefix.length,
            dynamicSuffixChars: activeParts.dynamicSuffix.length,
            playwrightGuidanceChars: playwrightGuidance.length,
          });
          const contextWindow = runtime.modelInfo?.contextWindow ?? 0;
          const blocked =
            contextWindow > 0 &&
            Number.isFinite(contextWindow) &&
            measured.estimatedInputTokens + Math.max(0, turnMaxOutputTokensParam.maxOutputTokens ?? 0) > contextWindow;
          if (stepNumber !== undefined || blocked)
            recordPreparedRequest(
              {
                sessionId: deps.session?.id,
                modelId: runtime.modelId,
                callId: _topCallId,
                stepNumber: stepNumber ?? 0,
                requestPhase: stepNumber === undefined ? "preflight" : "step",
                contextWindowTokens: runtime.modelInfo?.contextWindow ?? 0,
                reservedOutputTokens: turnMaxOutputTokensParam.maxOutputTokens,
                contextStage: taskContext.enabled ? taskContext.snapshot().stage : undefined,
                contextStageSource: taskContext.enabled ? taskContext.selectionSource : undefined,
              },
              { ...measured, contextBudgetBlocked: blocked ? 1 : 0 },
              measurePrompt.toolSchemas,
            );
          assertRequestFitsContext(
            measured.estimatedInputTokens,
            runtime.modelInfo?.contextWindow ?? 0,
            turnMaxOutputTokensParam.maxOutputTokens,
          );
        };

        // Task 2.6a — assign a fresh correlation ID for this top-level streamText call.
        const _topCallId = crypto.randomUUID();
        deps.setCurrentCallId(_topCallId);
        // Capture finishReason so we can surface "round cap hit" as a visible
        // toast — without this, the agent silently stops mid-flight when
        // stepCountIs(maxToolRounds) fires and the user sees the TUI freeze
        // (session 7dcf8fd7d6a4 hit exactly 100 rounds → looked like a crash).
        let _lastFinishReason: string | null = null;
        // Output-limit handling decided once the stream drained (see the
        // `_finalMessages` assembly below); acted on after the turn is persisted.
        let _outputLimitAction: OutputLimitAction = "none";
        // F3b — track hard cap hit for visible toast after stream ends.
        let _hardCapHit = false;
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
        let hysteresisState = initCompactionHysteresisState();
        // C3 — "ask before an automatic compaction" is a ONE-SHOT per turn.
        // Same scope as hysteresisState above (this block runs once per
        // streamText turn). Prior art for why this must be gated rather than
        // fired per step: the identity contract in subagent-compactor.ts, where
        // a no-op returning a fresh array made a note fire on every step.
        let compactConsultAskedThisTurn = false;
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
        // Substitute the enriched user message for the current turn so the LLM sees PIL additions,
        // while leaving the DB-persisted `deps.messages` clean for future turns.
        const _canonicalMessagesForCall = (deps.messages as any[]).map((m: any) =>
          m === userModelMessage
            ? _willFoldDynamicTail
              ? foldDynamicTailIntoUserMessage(userEnrichedMessage, _nonClaudeDynamicTail)
              : userEnrichedMessage
            : m,
        );
        const requestHistory = !_isClaudeModel && deps.session ? deps.requestHistory : undefined;
        const historyScope = JSON.stringify([
          deps.session?.id,
          deps.bash.getCwd(),
          runtime.modelId,
          systemForModel,
          deps.permissionMode,
          deps.bash.getSandboxMode(),
          getCompactionFocus(),
          topLevelCompactThreshold,
          topLevelCompactKeepLast,
          topLevelCompactTailBudget,
        ]);
        if (taskContext.working.active() || taskContext.working.retainedToolIds().length > 0) requestHistory?.clear();
        const historyReplay = requestHistory?.project(_canonicalMessagesForCall, historyScope);
        let historyReplayRestored = false;
        const _messagesForCall = historyReplay?.messages ?? _canonicalMessagesForCall;
        if (wireDebug.enabled) {
          wireDebug.logRequest({
            providerId: runtime.modelInfo?.provider ?? "unknown",
            modelId: runtime.modelId,
            messages: _messagesForCall as readonly unknown[],
            systemChars: (systemForModel as unknown as { length?: number })?.length ?? 0,
            toolNames: tools ? Object.keys(tools as Record<string, unknown>) : undefined,
            providerOptions: providerOpts,
          });
        }
        // sanitizeHistory is identity for every provider (kept as a hook
        // for future provider-specific quirks). Reasoning round-trips
        // natively via @ai-sdk/openai-compatible — see
        // src/providers/__tests__/reasoning-roundtrip.test.ts.
        // Fold BEFORE caching so the cache breakpoint lands on the final user
        // message rather than on a trailing system note. See
        // system-message-fold.ts: a system message after user/assistant turns
        // is unrepresentable for Anthropic and the API rejects the request.
        const _topMessagesForCall = applyAnthropicPromptCaching(
          foldMidConversationSystemMessages(
            turnCaps.sanitizeHistory(
              taskContext.enabled ? taskContext.working.project(_messagesForCall) : _messagesForCall,
            ) as typeof deps.messages,
          ) as typeof deps.messages,
          runtime.modelId,
        );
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
          maxToolRounds: Math.max(1, deps.maxToolRounds - emptyFinalSpentSteps),
          hardMaxToolRounds: Math.max(1, deps.hardMaxToolRounds - emptyFinalSpentSteps),
        });
        const _noProgress = _stepLimits.stopOnNoProgress ? createNoProgressGuard() : null;
        let _noProgressHit = false;
        // S1b (R30) — end the turn without the closing model call only when the
        // model asked for it (endTurn:true on a dispatch-only step; see
        // dispatch-only-turn.ts). Only where a finished job is guaranteed to
        // wake the agent again: orchestrator role, TUI running the auto-wake
        // poll, auto-wake on. Set by dynamicStopWhen, read by the F6 block.
        // `hasWakePoll` is the per-agent half of that guarantee (the TUI main
        // agent only); the same predicate gates the `endTurn` tool schema, so an
        // agent that cannot be woken never sees the flag.
        let _dispatchEndTurn: { jobs: StartedJob[]; text: string } | null = null;
        const _endTurnAfterDispatch =
          deps.executionRole === "orchestrator" &&
          deps.hasWakePoll === true &&
          isEndTurnAfterDispatchEnabled() &&
          isBackgroundAutoWakeEnabled() &&
          isTuiActive();
        const _baseDynamicStopWhen = createToolLoopCapPredicate({
          initialCap: _stepLimits.softCap,
          ask: async (info) => {
            // Auto-recover a "cap" (tool-round ceiling) halt: compact the history and keep
            // going, instead of stopping and telling the user to /compact
            // (prompts.ts). Capped so a runaway turn still terminates;
            // pattern-loop halts are excluded (agent is stuck).
            if (shouldAutoRecoverToolLimit(info, toolLimitAutoRecoverCount, TOOL_LIMIT_AUTO_RECOVER_CAP)) {
              toolLimitAutoRecoverCount++;
              try {
                const _cw = runtime.modelInfo?.contextWindow ?? 0;
                if (_cw > 0) {
                  await deps.compactForContext(provider, system, _cw, signal, deps.getCompactionSettings(_cw), false);
                  // A compacted round resets context to O(N) input (cheap), so the
                  // hard-cap's cost-runaway purpose is served — grant the turn more
                  // headroom instead of letting the 1.5× hard ceiling strand a
                  // genuinely productive long task. Bounded inside the Agent.
                  deps.extendHardCeilingForAutoCompaction?.();
                }
              } catch (err) {
                logger.error("orchestrator", "tool-limit auto-recover compaction failed", {
                  message: err instanceof Error ? err.message : String(err),
                });
              }
              const _ar2 = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                | { emitEvent: (e: unknown) => void }
                | undefined;
              _ar2?.emitEvent({
                t: "event",
                kind: "toast",
                level: "info",
                text: `đạt giới hạn bước — đã tự nén ngữ cảnh và tiếp tục (lần ${toolLimitAutoRecoverCount}/${TOOL_LIMIT_AUTO_RECOVER_CAP})`,
              });
              return "continue";
            }

            if (info.kind === "pattern") {
              if (patternLoopInjectCount < 1) {
                patternLoopInjectCount++;
                patternLoopForceHalt = true;
                // Host-built, not persisted: seq null keeps the later seqs on their own messages.
                deps.conversation.append(
                  {
                    role: "user",
                    content: `[System Warning: You have called tool '${info.toolName}' ${info.count} times with similar arguments in this turn. If you are stuck in a loop, please re-evaluate your plan, change your approach, or explain the blocker. Do not repeat the same unsuccessful tool call.]`,
                  },
                  null,
                );
                return "stop";
              }
            }

            // Query the agent itself to make the decision instead of showing a raw user askcard
            // Active only in headless (batchApi) mode — TUI users expect the CLI to stop and wait.
            if (deps.batchApi && agentLoopDecisionCount < MAX_AGENT_LOOP_DECISIONS) {
              try {
                const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                  | { emitEvent: (e: unknown) => void }
                  | undefined;
                _ar?.emitEvent({
                  t: "event",
                  kind: "toast",
                  level: "info",
                  text:
                    info.kind === "pattern"
                      ? `phát hiện lặp tool liên tục — đang hỏi ý kiến agent có muốn tiếp tục không...`
                      : `đạt giới hạn số bước (${info.stepNumber} bước) — đang hỏi ý kiến agent có muốn tiếp tục không...`,
                });

                const loopContext =
                  info.kind === "pattern"
                    ? `You have called the tool '${info.toolName}' repeatedly ${info.count} times in a row with similar inputs. This indicates you might be stuck in a tool loop.`
                    : `You have reached the tool execution limit of ${info.stepNumber} steps (cap: ${info.cap}).`;

                const systemPrompt =
                  `You are an AI loop-guard assistant. Your task is to evaluate the agent's progress and decide whether they should keep trying to run tools (continue) or stop and present their best answer now (stop).\n` +
                  `Choose 'stop' if the agent is stuck in an unproductive loop (e.g. repeated unsuccessful commands, permission errors, file reading loops without making progress), or if they already have enough information to write a final response.\n` +
                  `Choose 'continue' only if they are making active progress, are close to a breakthrough, or genuinely need a few more steps to verify their changes.\n\n` +
                  `Format your decision EXACTLY as:\n` +
                  `<decision>continue</decision> or <decision>stop</decision>\n` +
                  `followed by a brief 1-sentence explanation of your decision (in English).`;

                const recentMessages = deps.messages.slice(-10);
                const modelMessages = [
                  ...recentMessages,
                  {
                    role: "user" as const,
                    content: `[System Loop Guard Context: ${loopContext}\nBased on the conversation history and recent tool executions, do you need to continue executing tools or should you stop and summarize now?]`,
                  },
                ];

                // Stream + collect (NOT generateText): codex/oauth 400s non-stream requests.
                const { text: decisionText } = await generateTextStreamed({
                  model: runtime.model,
                  system: systemPrompt,
                  messages: modelMessages,
                  abortSignal: signal,
                });

                const cleanText = decisionText.trim();
                const match = cleanText.match(/<decision>(continue|stop)<\/decision>/i);
                const decision = match ? match[1].toLowerCase() : "stop";

                let reason = cleanText.replace(/<decision>.*?<\/decision>/gs, "").trim();
                // Strip DeepSeek's raw DSML or other XML tool leaks from the toast reason
                reason = reason.replace(/<[^>]+>/g, "").trim();

                _ar?.emitEvent({
                  t: "event",
                  kind: "toast",
                  level: "info",
                  text: `Agent quyết định: ${decision === "continue" ? "TIẾP TỤC" : "DỪNG LẠI"} (${reason || "không có lý do"})`,
                });

                agentLoopDecisionCount++;
                if (decision === "continue") {
                  return "continue";
                } else {
                  return "stop";
                }
              } catch (err) {
                logger.error("orchestrator", "loop auto-decision failed", { error: err });
              }
            }

            return deps.askToolLoopContinue ? await deps.askToolLoopContinue(info) : "stop";
          },
          // Phase 5 BUG-H — thread the resolved natural ceiling down so the
          // pattern askcard can pick a context-aware default action (continue
          // early in the run, stop once we're past 50% of the natural budget).
          naturalCeiling: _naturalCeiling,
        });
        // Phase 4 Plan 04 (4B) — compose per-session ceiling alongside the
        // existing cap + pattern guard. Logical OR: any condition true → halt.
        // Counter is per-SESSION and increments once per stopWhen invocation
        // (i.e. once per finished tool step), persisting across user turns
        // so a wandering 3-turn burst still trips at the matrix limit.
        const _ceilingSessionId = deps.session?.id ?? "no-session";
        // Phase 5 Fix 3 — capture the actual step number when the ceiling
        // trips so the halt toast can report the real value, not the
        // ceiling/ceiling literal that always showed e.g. "5/5" regardless
        // of how many steps the turn actually ran.
        const _ceilingHitAtStep = 0;
        // Phase 5 Fix 5 — matrix ceiling is now a SOFT BOUNDARY, never a
        // hard halt. Phase 4's hard halt was a blunt anti-wandering
        // measure that also blocked legitimate multi-step work: every
        // long task (improve coverage, optimize startup, refactor) ran
        // out of budget mid-flight and required the user to manually
        // type "tiếp tục". Wrong philosophy — "done" must be the agent's
        // call, not the counter's.
        //
        // What replaced the hard halt:
        //  - Scope-reminders (4A path, prepareStep above) inject
        //    "[approaching ceiling]" reminder at floor(ceiling*0.7) and
        //    repeat at K cadence. Past the ceiling, every step gets a
        //    re-anchor so the model is repeatedly nudged toward closure.
        //  - The dynamicStopWhen no longer checks the matrix ceiling at
        //    all. The only halt source is `_baseDynamicStopWhen` which
        //    enforces `deps.maxToolRounds` as the ULTIMATE runaway safety
        //    net (default raised; see CLI default).
        //  - 4R bash repeat detector still catches the dominant wandering
        //    pattern (identical command twice in a row).
        //  - F6 synthesis still ensures any natural stream-end without
        //    text gets a final summary.
        //
        // _ceilingHit and _ceilingHitAtStep are kept for telemetry: a
        // crossing event is logged for forensics, but no action is taken.
        const dynamicStopWhen = (async (state: { steps: ReadonlyArray<unknown> }) => {
          if (remainingMainSteps === 0) return true;
          // A native plan-review allowance is a host resource limit, not a
          // model-overridable pattern hint. End tool execution and let the
          // existing tool-free finalization report the unresolved review.
          if (planReviewBudget.stopRequested) return true;
          // F3b — HARD cap: absolute non-bumpable ceiling per user turn.
          // Fires AFTER the soft cap (maxToolRounds) has been bumped by the
          // user. Prevents runaway sessions (session 526a83cf22df: 16 LLM
          // calls for a single user message, 2.44M total input tokens).
          if (state.steps.length > _stepLimits.hardCap) {
            _hardCapHit = true;
            return true;
          }
          // `/ideal` only (hardCap is Infinity there): end a loop that is going
          // nowhere — consecutive steps that only repeat earlier calls with the
          // same results.
          if (_noProgress?.(state.steps)) {
            _noProgressHit = true;
            return true;
          }
          // convene_council fast-path: if the model queued a council convening
          // during this step, STOP now so the outer loop runs the council and
          // splices the synthesis BEFORE the model consumes the placeholder
          // tool_result. This is a fast-path only — the authoritative
          // consumption is the outer-loop check after the stream drains (a
          // phase-1 SAMR step ends on stepCountIs(1) and never reaches here).
          if (hasPendingCouncilConvene()) return true;
          // Terminal response tool: a `respond_*` call IS the model's final
          // structured answer (its `execute` is identity — the payload lives
          // in the tool-call args). `shouldHaltOnResponseTool` decides if the
          // emission is terminal vs a premature "blind" announce:
          //  - response tool AFTER real tool work (read/grep/bash) → terminal,
          //    halt now (kills d95113d3be09 seq=27: 7 reads → 87× respond loop
          //    at call #1, no extra round-trip for the common case).
          //  - a single blind response (no prior investigation) → do NOT halt;
          //    give the model the step it announced it would use to read code
          //    (session e4a9d97a90: lone blind respond_general was force-stopped
          //    by the old halt-on-first rule and the agent never investigated).
          //  - a 2nd blind response with still no real work → narration loop,
          //    halt. In-step spam (80× in one generation) is bounded separately
          //    by RESPONSE_TOOL_SPAM_CAP — stopWhen only runs BETWEEN steps.
          // Read from `state.steps` (the SDK's own per-step record) rather than
          // the for-await consumer's `responseToolCalled` flag — stopWhen runs
          // between steps and may evaluate before our consumer processed the
          // tool-result part, so the flag would race.
          const _steps = state.steps as ReadonlyArray<{ toolCalls?: ReadonlyArray<{ toolName?: string }> }>;
          if (shouldHaltOnResponseTool(_steps)) return true;
          // S1b (R30) — the model marked its background dispatch as the last
          // action of the turn (endTurn:true) and the step only launched
          // workers: their results wake the agent, so no closing call.
          if (_endTurnAfterDispatch) {
            const endTurn = explicitEndTurnDispatch(state.steps.at(-1) as DispatchStepLike | undefined);
            if (endTurn) {
              _dispatchEndTurn = endTurn;
              return true;
            }
          }
          const base = await _baseDynamicStopWhen(state);
          if (base) return true;
          const next = incSessionStep(_ceilingSessionId);
          // Telemetry-only: record the first time the counter crosses
          // the matrix ceiling, so post-hoc queries can correlate the
          // ceiling crossing with task completion outcomes. No halt.
          if (next === _stepCeiling) {
            try {
              if (deps.session?.id) {
                logInteraction(deps.session.id, "f6_synthesis", {
                  data: {
                    outcome: "ceiling_crossed_softly",
                    stepAtCrossing: next,
                    naturalCeiling: _naturalCeiling,
                    taskType: _ceilingTaskType,
                    size: _ceilingSize,
                    hardCapMaxToolRounds: deps.maxToolRounds,
                  },
                });
              }
            } catch (err) {
              // Intentional ignore: telemetry must never break the turn; logged at debug.
              logTelemetryFailure("f6_synthesis", err);
            }
          }
          return false;
        }) as unknown as StopCondition<typeof tools>;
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
          : _hasResponseTools && turnCaps.supportsClientTools(runtime.modelInfo)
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
              supportsClientTools: turnCaps.supportsClientTools(runtime.modelInfo),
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
        // Silent-hang guard: abort the stream (and surface a toast in the
        // catch below) if the provider sends no chunk for too long. Re-armed
        // on every chunk via stall.pet(), so it never kills an actively
        // streaming call. Disposed when the stream ends or errors.
        stallTriggered = false;
        // Second timer (progressTimeoutMs) is the no-forward-progress guard.
        // stall.pet() re-arms the any-activity timer on EVERY chunk — including
        // a reasoning model's reasoning-delta — so an endless chain-of-thought
        // keeps it alive and it never fires (observed live 2026-07-10: a
        // deepseek-v4-flash sub-SESSION churned reasoning 30+ min, 1.4M input
        // tokens, ZERO text/tool output; the 2-min stall watchdog never tripped).
        // The progress timer is reset ONLY by stall.petProgress() on real output
        // (text-delta / tool-call), aborting a runaway-reasoning loop while a
        // legitimately long reasoning burst that DOES emit output survives.
        const recordProviderStall = (kind: "idle" | "progress") => {
          stallTriggered = true;
          toolActivityExpired = ownedToolActivities.size > 0;
          if (toolActivityExpired) {
            stallErrorMessage =
              "Tool execution exceeded its activity budget. The request was cancelled; review partial changes before retrying.";
          }
          const data = {
            kind,
            callId: _topCallId,
            model: runtime.modelId,
            phase: toolActivityExpired ? "tool-execution" : "provider-stream",
            chunksThisAttempt,
            chunksThisStep,
          };
          breadcrumb("mainStream.provider.stall", { sessionId: deps.session?.id, ...data });
          logger.warn(
            "orchestrator",
            toolActivityExpired ? "Tool activity deadline fired" : "Provider stream deadline fired",
            data,
          );
          try {
            if (deps.session)
              logInteraction(deps.session.id, "error", {
                eventSubtype: toolActivityExpired ? "tool-stall" : "provider-stall",
                data,
              });
          } catch (err) {
            logger.error("orchestrator", "Failed to record provider stall", {
              error: err instanceof Error ? err.message : String(err),
              ...data,
            });
          }
        };
        const stall = createStallWatchdog(
          getProviderStallTimeoutMs(),
          () => recordProviderStall("idle"),
          {
            progressTimeoutMs: getProviderProgressTimeoutMs(),
            onProgressFire: () => {
              recordProviderStall("progress");
              console.error(
                `[tool-engine] stream aborted: no text/tool output for ${getProviderProgressTimeoutMs()}ms ` +
                  `(runaway reasoning / no forward progress) model=${runtime.modelId}`,
              );
            },
          },
          // Hold the stream open while a blocking `ask_user` card awaits a human.
          () => isInteractivePaused() || isToolActivityLive(Date.now(), ownedToolActivities),
        );
        // Round 5 (G8 HIGH #2): a request is now genuinely in flight, awaiting
        // its first byte. The single `pingTurnProgress()` above buys the
        // top-level turn watchdog exactly ONE more 120s idle window — a
        // provider slower than that to first token (measured: z.ai/glm-4.7,
        // `stream_start` landing 2m19s after a watchdog kill) is still raced
        // against and can lose even though `stall` above is the mechanism
        // actually responsible for judging this call dead. Keep re-pinging on
        // an interval for up to `getFirstTokenTimeoutMs()` (default 600s,
        // comfortably above `stall`'s own ceiling) so THAT dedicated,
        // re-promptable watchdog — not a race with the generic top-level one —
        // is what decides "alive but slow" vs. "actually hung". Stopped the
        // moment `stall` sees a chunk (pet()) or is torn down (dispose()): no
        // call site of either needs to change, so every existing exit path
        // (success, abort, error, the mid-loop continuation reusing this same
        // `stall`) is covered automatically. Round 6: the ceiling is now the
        // built-in `maxMs`/`onCeiling` on `startPeriodicTurnProgressPing`
        // itself (was hand-rolled here in round 5) — same behaviour, one less
        // bespoke timer to keep correct.
        const stopFirstTokenPing = startPeriodicTurnProgressPing({
          maxMs: getFirstTokenTimeoutMs(),
          onCeiling: () => {
            breadcrumb("pre-stream.mainStream.firstTokenCeiling", {
              sessionId: deps.session?.id,
              maxMs: getFirstTokenTimeoutMs(),
            });
          },
        });
        const _origStallPet = stall.pet.bind(stall);
        const _origStallDispose = stall.dispose.bind(stall);
        (stall as { pet: () => void }).pet = () => {
          stopFirstTokenPing();
          _origStallPet();
        };
        (stall as { dispose: () => void }).dispose = () => {
          stopFirstTokenPing();
          _origStallDispose();
        };
        disposeProviderWatchdog = () => {
          stall.dispose();
          breadcrumb("mainStream.provider.end", { sessionId: deps.session?.id, callId: _topCallId });
        };
        const providerSignal = combineAbortSignals(signal, stall.signal) ?? signal;
        // F3c — hard-cap LLM calls per turn before this streamText()
        if (++llmCallsThisTurn > MAX_LLM_CALLS_PER_TURN) {
          stall.dispose();
          yield {
            type: "error",
            content: `Turn aborted: reached the limit of ${MAX_LLM_CALLS_PER_TURN} LLM calls for this message. Try a narrower request or break your task into smaller steps.`,
            isAuthError: false,
          };
          yield { type: "done" };
          return;
        }
        breadcrumb("mainStream.provider.start", {
          sessionId: deps.session?.id,
          callId: _topCallId,
          model: runtime.modelId,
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
          model: runtime.model,
          system: systemForModel,
          messages: _topMessagesForCall,
          tools,
          toolChoice: _finalToolChoice,
          stopWhen: stepRouterPhase === "phase1" ? stepCountIs(1) : dynamicStopWhen,
          maxRetries: 0,
          abortSignal: providerSignal,
          // Repair malformed tool-call JSON args before they bubble up as
          // InvalidToolInputError → tool-error → repetition-detector abort.
          // Conservative: only fixes the two observed Qwen-style defects.
          // See src/orchestrator/tool-args-repair.ts for the transforms.
          experimental_repairToolCall: repairToolCallHook,
          prepareStep: async ({ stepNumber: sn, messages: stepMessages }) => {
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
                historyReplayRestored = true;
              }
            }
            taskContext.working.setSource(stepMessages);
            if (taskContext.enabled) stepMessages = taskContext.working.project(stepMessages);
            chunksThisStep = 0;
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
            // --- Live-queue steering injection ---------------------------
            // Drain the UI steer queue ONCE per prepareStep call (sn >= 1),
            // accumulate into pendingSteers, and graft pendingSteers onto the
            // messages this step returns. Dedup-by-content makes re-appending
            // idempotent even if a stall-reprompt restart re-reads history.
            const withSteers = (r: { messages?: typeof stepMessages }): { messages?: typeof stepMessages } => {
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
                pendingSteers.push(..._newSteers);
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
                if (pendingSteers.length === 0) return r;
                const _base = r.messages ?? stepMessages;
                const _existingContents = new Set(
                  _base
                    .filter((m) => m.role === "user")
                    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))),
                );
                const steersToAdd = pendingSteers.filter((s) => {
                  const sContent = typeof s.content === "string" ? s.content : JSON.stringify(s.content);
                  return !_existingContents.has(sContent);
                });
                if (steersToAdd.length === 0) return r;
                const insertIdx = _base.length;
                return {
                  ...r,
                  messages: [
                    ..._base.slice(0, insertIdx),
                    ...steersToAdd,
                    ..._base.slice(insertIdx),
                  ] as typeof stepMessages,
                };
              })();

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
                isChitchat && !taskContext.working.active()
                  ? _view
                  : projectTaskContext(_view, taskContext, deps.executionRole);
              const completionScope = ownedCompletionScope(
                deps.bash.getCwd(),
                deps.session?.id,
                deps.executionRole,
                currentTurnFlowUsed,
              );
              const scoped = completionScope
                ? stickyAnnotations.attach(projected, completionScopeGuidance(completionScope))
                : projected;
              capturePromptBreakdown(scoped, sn);
              // Fold + cache markers run LAST, after every attach*/project* step:
              // attachReminderToMessages falls back to pushing a fresh system
              // message when the tail is not a tool result (step 0, user-steer
              // tails), which re-creates the mid-conversation system message the
              // provider rejects. Also covers the `r.messages === undefined` path.
              const prepared = applyAnthropicPromptCaching(
                foldMidConversationSystemMessages(scoped),
                runtime.modelId,
              ) as typeof stepMessages;
              return { ...baseRes, messages: prepared };
            };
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
            const { preserveFullContext: hasPreserve, keepToolIds: preservationIds } =
              readContextPreservation(stripped);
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
              (historyReplayRestored && (historyReplay?.savedChars ?? 0) > 0 && keepToolIds.length > 0)
            ) {
              return withSteers({ messages: stripped });
            }

            // F2 — envelope = system prompt + JSON-Schema of every tool
            // re-sent on every step. Without this the threshold check
            // ignored 20-50K of fixed prompt overhead and the compactor
            // sat dormant just below its limit while billed input climbed.
            //
            // Task 4b — retained step annotations are re-sent on every step
            // but are absent from `stripped` (the SDK history), so count them
            // here too: one addend feeds the compactor, its C3 predictor, the
            // hysteresis size (currChars) and the pre-compaction warning.
            const envelopeChars =
              computeEnvelopeChars(systemForModel, tools) + stickyAnnotations.retainedChars(stripped);
            // G1 + G2 — feed the model's context window so the compactor
            // can pick a token-aware threshold and shrink keepLastTurns
            // when the window is approaching its ceiling.
            const contextWindowTokens = runtime.modelInfo?.contextWindow ?? 0;
            // Idea 4: fire-and-forget persist of elided tool outputs to EE (source=tool-artifact)
            // so retrieve_tool_result can rehydrate the full result from its ID.
            // Use process-level fallbacks (prepareStep closure does not directly expose outer cwd/session in this scope).
            const _cwd = process.cwd();
            const _sess: string | undefined = undefined; // best-effort; EE artifact still indexable by content + meta.toolCallId
            const persistArtifact = (toolCallId: string, toolName: string, fullContent: string, reason: string) => {
              // Local-first: record the FULL output in-process so ee_query can
              // rehydrate it even if EE is down (the EE extract below caps at 8k
              // and needs the network; the cache keeps up to 200k, no network).
              recordArtifact(toolCallId, toolName, fullContent);
              // Lived-experience telemetry: count this elision so a later
              // "cảm nhận trong CLI" question answers from data, and so the
              // post-compaction note can list what it just stubbed.
              recordElision(toolCallId, toolName, fullContent.length, sn);
              try {
                getDefaultEEClient()
                  .extract(
                    {
                      transcript: fullContent.slice(0, 8000),
                      projectPath: _cwd,
                      meta: {
                        source: "tool-artifact",
                        toolCallId,
                        toolName,
                        reason,
                        sessionId: _sess,
                        elidedAtStep: sn,
                      },
                    },
                    AbortSignal.timeout(700),
                  )
                  .catch((err: unknown) => {
                    // Fail-open: the elision already happened; EE ingest is a bonus.
                    logger.debug("orchestrator", "[tool-engine] EE extract of elided tool artifact failed", {
                      toolCallId,
                      toolName,
                      error: (err as Error)?.message,
                    });
                  });
              } catch (err) {
                // Fail-open: a synchronous EE client fault must not block the elision.
                logger.debug("orchestrator", "[tool-engine] EE extract of elided tool artifact threw", {
                  toolCallId,
                  toolName,
                  error: (err as Error)?.message,
                });
              }
            };
            // T1.1 + T1.2 — reasoning models (DeepSeek V4 Flash, R1) emit 2K-5K
            // CoT tokens per turn that accumulate across the multi-step loop.
            // Strip old reasoning and compact earlier to cut cumulative input.
            // Small-context reasoning models (< 100K) use ratio 0.2 (fire at
            // 20% fill) because their per-step overhead (system + tools + CoT)
            // already consumes ~30-40% of the window, leaving little headroom.
            const isReasoningModel = runtime.modelInfo?.reasoning === true;
            const reasoningFillRatio = isReasoningModel
              ? contextWindowTokens > 0 && contextWindowTokens < 100_000
                ? 0.2
                : 0.3
              : undefined;
            // C1 — resolve the preservation focus the MAIN-CONTEXT agent stated
            // via the `compact` tool. Before this, `consumeProactiveCompact()`
            // below read `instructions` and threw it away: the agent could say
            // HOW to compact and the answer never reached the compactor.
            const resolveFocusNote = (override?: string | null): string | undefined => {
              try {
                const f = (typeof override === "string" && override.trim() ? override : null) ?? getCompactionFocus();
                return f && f.trim().length > 0 ? f : undefined;
              } catch (err) {
                logger.warn("orchestrator", "[tool-engine] compaction focus lookup failed", {
                  error: (err as Error)?.message,
                });
                return undefined; // fail open — compact exactly as before
              }
            };
            const compactOptsBase = () => ({
              thresholdChars: topLevelCompactThreshold,
              // Rec #1 (cheap part): on meta/self-eval turns keep a couple more
              // trailing tool turns verbatim — those carry the reasoning the
              // agent is being asked to reflect on, and over-eliding them is
              // exactly what starves a self-evaluation. One boolean, no new
              // detection logic (isMetaAnalysisPrompt already gates layer3/5).
              keepLastTurns: topLevelCompactKeepLast + (isMetaAnalysisPrompt(userMessage) ? 2 : 0),
              label: "top-level",
              envelopeChars,
              contextWindowTokens,
              contextFillRatio: getTopLevelCompactWindowFraction() ?? reasoningFillRatio,
              keepToolIds: [...keepToolIds, ...currentTurnToolIds],
              stripOldReasoning: isReasoningModel,
              tailBudgetChars: topLevelCompactTailBudget,
            });
            // Options are spelled ONCE in compactOptsBase so the C3 predictor
            // (estimateCompactionPressure) and the compaction it predicts cannot
            // drift apart. persistArtifact is deliberately NOT in the base: the
            // predictor must not persist anything, only this real run may.
            const runCompaction = (focusOverride?: string | null): ModelMessage[] => {
              const compacted = compactSubAgentMessages(stripped, {
                ...compactOptsBase(),
                focusNote: resolveFocusNote(focusOverride),
                persistArtifact,
                // Deliberately NOT in compactOptsBase, for the same reason
                // persistArtifact is not: the base is shared with the C3
                // predictor (estimateCompactionPressure), which only re-derives
                // the cut point — it elides nothing. A side-effecting callback
                // in shared options would invalidate dedup ledgers for results
                // still in the model's view, forcing re-serves that fix nothing.
                // Only the run that actually rewrites history may report.
                //
                // Anything elided HERE did leave the model's view, so no pointer
                // from either layer may name it any more. This is the path the
                // `compact` tool forces, and the one that preceded the measured
                // nine-call dead-pointer loop.
                onElide: (ids) => {
                  if (_topLevelCapState) noteElidedForCap(_topLevelCapState, ids);
                  deps.crossTurnDedup?.noteElided(ids);
                },
              });
              if (
                compacted !== stripped &&
                !taskContext.working.active() &&
                keepToolIds.length === 0 &&
                pendingSteers.length === 0
              ) {
                requestHistory?.remember(deps.messages, compacted, historyScope);
              }
              return compacted;
            };

            // O3 — compaction hysteresis (holds the frozen compacted prefix
            // between compactions so the provider prompt-cache prefix stays
            // byte-stable across steps instead of breaking as the keepLast
            // boundary slides). See applyCompactionHysteresis.
            const currChars = cumulativeMessageChars(stripped) + envelopeChars;
            // Proactive compaction (agent called the `compact` tool). Consume the
            // one-shot request and FORCE a compaction this step, bypassing the
            // hysteresis threshold — the agent explicitly asked to shed context,
            // so a one-time cache-prefix break is the intended trade. Re-seed the
            // hysteresis state to the fresh compacted prefix so the following
            // steps hold it steady (no per-step churn) until it grows again.
            const _proactiveCompact = consumeProactiveCompact();
            let compacted: ModelMessage[];
            if (_proactiveCompact) {
              const _forced = runCompaction(_proactiveCompact.instructions);
              const _didForce = _forced !== stripped;
              compacted = _forced;
              hysteresisState = _didForce
                ? { frozenCompacted: _forced, frozenStrippedLen: stripped.length, lastCompactTriggerChars: currChars }
                : hysteresisState;
              if (_didForce) {
                recordCompaction(sn);
                deps.noteDeliberateCompaction?.();
              }
              try {
                const _arPc = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                  | { emitEvent: (e: unknown) => void }
                  | undefined;
                _arPc?.emitEvent({
                  t: "event",
                  kind: "toast",
                  level: "info",
                  text: _didForce
                    ? "đã nén ngữ cảnh theo yêu cầu của agent — tiếp tục tác vụ"
                    : "agent yêu cầu nén nhưng chưa có gì để nén — tiếp tục",
                });
              } catch (err) {
                // Toast is best-effort; the compaction itself already happened.
                logger.debug("orchestrator", "[tool-engine] proactive-compaction toast emit failed", {
                  error: (err as Error)?.message,
                  step: sn,
                });
              }
            } else {
              // C3 — an AUTOMATIC compaction must ask the main-context agent
              // first. Compute (read-only, no side effects) whether one would
              // elide anything on this step, then let the pure policy decide
              // whether we can afford to defer it by exactly one step.
              // Fail-open in every direction: any fault here degrades to the
              // pre-existing behaviour (compact silently, as before).
              let _consult: ReturnType<typeof evaluateCompactionConsult> = null;
              try {
                if (!compactConsultAskedThisTurn && !getCompactionFocus()) {
                  const _pressure = estimateCompactionPressure(stripped, compactOptsBase());
                  _consult = evaluateCompactionConsult({
                    wouldCompact: _pressure.wouldCompact,
                    alreadyAsked: compactConsultAskedThisTurn,
                    agentFocus: getCompactionFocus(),
                    ctxFill: _pressure.ctxFill,
                    contextWindowTokens,
                    estPromptTokens: _pressure.estPromptTokens,
                    stepNumber: sn,
                    carriedPrefixReplayed: (historyReplay?.savedChars ?? 0) > 0 && !historyReplayRestored,
                  });
                }
              } catch (err) {
                logger.warn("orchestrator", "[tool-engine] compaction consult evaluation failed", {
                  error: (err as Error)?.message,
                  step: sn,
                });
                _consult = null;
              }

              if (_consult?.action === "defer") {
                // Hand this step back UN-compacted with the question attached.
                // The compaction happens on the next step, honouring whatever
                // focus the agent states (see resolveFocusNote above).
                compactConsultAskedThisTurn = true;
                return withSteers({ messages: stickyAttach(stripped, _consult.note) });
              }

              const _hyst = applyCompactionHysteresis({
                stripped,
                currChars,
                hysteresis: compactHysteresis,
                state: hysteresisState,
                runCompaction,
              });
              compacted = _hyst.compacted;
              hysteresisState = _hyst.state;
              // Count only ACTUAL (re)compactions, not held-boundary steps — the
              // compaction counter drives the cache-churn telemetry this fixes.
              if (_hyst.didRecompact) {
                recordCompaction(sn);
                deps.noteDeliberateCompaction?.();
              }

              if (_consult?.action === "ask-and-compact" || _consult?.action === "compact-at-turn-start") {
                // The compaction already ran above, and the note says so rather
                // than promising a deferral that did not happen. Either no
                // headroom to wait (ask-and-compact), or step 0 of a turn with no
                // replayed prefix, where a deferral re-sends the whole carried-in
                // history uncached and
                // rewrites it on step 1 (compact-at-turn-start). The flag also
                // stops a later step re-consulting on the UN-compacted `stripped`
                // and handing the full history back mid-turn.
                compactConsultAskedThisTurn = true;
                return withSteers({
                  messages: stickyAttach(coalesceReadOnlyMessages(compacted), _consult.note),
                });
              }
            }

            const coalesced = coalesceReadOnlyMessages(compacted);
            // (recordCompaction already handled per-branch above.)
            // Pre-compaction visibility: give the agent one step of notice
            // before B4 actually rewrites history into stubs. This is the
            // advance warning that was missing — agent can now decide to
            // summarize, finish, or request preservation. Fires when we did
            // NOT compact this step (compacted === stripped, restored by the
            const _preWarnChars = cumulativeMessageChars(stripped) + envelopeChars;
            if (coalesced === stripped && shouldPreWarnCompaction(_preWarnChars, topLevelCompactThreshold)) {
              const _cp = buildCheckpointReminder(sn);
              const _pre = `[pre-compaction warning at step ${sn} — next step(s) will likely rewrite older tool results to stubs (threshold ${topLevelCompactThreshold}, keepLast=${topLevelCompactKeepLast}). ${_cp} Keep working toward the goal: the host compacts and continues by itself, and the compact tool sheds old history now if useful.]`;
              return withSteers({ messages: stickyAttach(stripped, _pre) });
            }
            // ---- Read-only tool batching interceptor ----
            // The system prompt already instructs batching (BATCH ALL TOOL
            // CALLS — HARD RULE), but models like DeepSeek frequently ignore
            // it and emit 1 read-only call per step. This injects a concrete,
            // in-context reminder right before the next LLM call when the
            // previous step had ≤2 all-read-only tool calls. Cost: ~0 extra
            // context. Effect: reduces tool rounds 2-3x on the same work.
            if (sn >= 1) {
              let _lastAsst: (typeof stepMessages)[0] | null = null;
              for (let _i = stepMessages.length - 1; _i >= 0; _i--) {
                if (stepMessages[_i].role === "assistant") {
                  _lastAsst = stepMessages[_i];
                  break;
                }
              }
              if (_lastAsst && Array.isArray(_lastAsst.content)) {
                let _total = 0,
                  _ro = 0;
                for (const _p of _lastAsst.content) {
                  if ((_p as any).type === "tool-call") {
                    _total++;
                    if (READ_ONLY_TOOLS.has((_p as any).toolName as string)) _ro++;
                  }
                }
                if (_total > 0 && _ro === _total && _total <= 2) {
                  // Prefer the SINGLE-CALL multi-path form (read_file file_paths=[…])
                  // over "parallel tool_calls": a batch of parallel tool_calls is
                  // reshaped into sequential single-call turns for the kimi/glm/
                  // deepseek-go cohort (splitParallelToolCalls) — which re-inflates
                  // history and defeats the batching win. One read_file carrying N
                  // paths is ONE tool_call → never split → the token cut holds on
                  // every provider.
                  const _b =
                    deps.executionRole === "orchestrator"
                      ? "[Tool batching: group independent exposed coordination calls when useful. Delegate substantive inspection, audits and probes to eligible workers; do not probe missing work tools. Pending background jobs require ending the turn, not repeated polling.]"
                      : `[Tool batching: you called ${_total} read-only tool(s) one-at-a-time — each extra call re-sends the whole conversation, so N single reads cost O(N²) tokens. To read MULTIPLE files, call read_file ONCE with file_paths=["a","b","c"] — a SINGLE tool_call that no provider splits. For other read-only tools (grep, bash_output_get), emit all pending calls in ONE assistant turn. Do NOT sequence reads across steps.]`;
                  // Attach to `coalesced` (the B4-compacted history), NOT `stripped`:
                  // read-only tools (read_file/grep/…) are exactly what triggers this
                  // reminder, and returning `stripped` here silently discarded the
                  // compaction computed above — so on any loop where the model emits
                  // ≤2 read-only calls per step (DeepSeek does this constantly) older
                  // tool results were never elided and cumulative input grew unbounded.
                  return withSteers({ messages: stickyAttach(coalesced, _b) });
                }
              }
            }
            // Phase 4A — scope reminder injection (REQ-005).
            // Cadence K = 3/5/8 for small/medium/large. Soft-warn fires
            // ONCE per session at floor(ceiling*0.7). Reminder lives in
            // the tool_result/system channel so B3/B4 compaction cannot
            // strip it (system-prompt path is unsafe at high step counts).
            // Ceiling reuses the 4B (task_type × size) matrix result
            // resolved above (`_stepCeiling`, `_ceilingTaskType`,
            // `_ceilingSize`, `_ceilingSessionId`) so the reminder and the
            // halt boundary agree on the same number.
            const _scopeSize: ComplexitySize = _ceilingSize;
            const _scopeK = cadenceForSize(_scopeSize);
            const _scopeCeiling = Math.max(1, _stepCeiling ?? deps.maxToolRounds ?? 30);
            const _scopeStep = sn;
            const _shouldRemind = shouldInjectReminder(_scopeStep, _scopeK);
            const _shouldWarn = shouldInjectSoftWarn(_scopeStep, _scopeCeiling, _ceilingSessionId);
            // Phase 5 Fix 5 (revised) — past the natural matrix ceiling the
            // orchestrator emits a STRONG re-anchor reminder, but only when
            //   (a) crossing the ceiling for the first time (one-shot), OR
            //   (b) hitting a normal cadence step (multiple of K).
            // Original Phase 5 Fix 5 fired on EVERY step past ceiling, which
            // on long-running sessions (e.g. step 77 / ceiling 6 in session
            // 1f29e238a816) produced 70+ redundant reminders that bloated
            // the tool_result channel and forced the model into a "YES still
            // on scope" loop on every tool call.
            const _pastNaturalCeiling = _scopeStep > _naturalCeiling;
            const _justCrossedCeiling = shouldInjectCeilingCrossing(_scopeStep, _naturalCeiling, _ceilingSessionId);
            const _pastCeilingAtCadence = _pastNaturalCeiling && _shouldRemind;
            // Fix #8 — self-repetition one-shot. Fires when the assistant
            // has opened the last 3 streamText steps with the same 4-word
            // phrase (e.g. "YES still on scope" — session 1f29e238a816
            // emitted 15 such bursts past ceiling). Reminder is attached
            // alongside (and before) any scope reminder so the model sees
            // the behavioural correction first.
            const _shouldRepeatReminder = shouldInjectRepetitionReminder(_ceilingSessionId);
            if (_shouldRemind || _shouldWarn || _justCrossedCeiling || _shouldRepeatReminder) {
              const _baseReminder = buildScopeReminder({
                step: _scopeStep,
                ceiling: _scopeCeiling,
                taskType: _ceilingTaskType,
                size: _scopeSize,
                originalPrompt: userMessage,
              });
              // Strong re-anchor only on the crossing event or a cadence step
              // past ceiling, not on every silent step in between.
              //
              // The wording is load-bearing and was measured wrong. It used to
              // open "[past natural budget — step N/M]" and tell the model to
              // "emit final answer NOW". Nothing here halts anything — the
              // matrix ceiling stopped being a halt source in Phase 5 Fix 5
              // (see the comment above dynamicStopWhen), and the only real cap
              // is `deps.maxToolRounds`. But the model has no way to know that,
              // and this text repeats at cadence.
              //
              // Measured (2026-09-09, session e28336959a62, ceiling 10, 74 tool
              // calls): the agent stopped mid-task with a real work list still
              // open and wrote "CÒN LẠI (chưa làm do hết budget)" — "remaining,
              // not done, out of budget". No budget was ever configured, and no
              // event cut the run: `loop_cap_auto` had already auto-answered
              // `continue`. The model was repeating this string back. A
              // reminder said often enough stops being a hint and becomes an
              // instruction, and the code comment above already states the
              // intended philosophy: "done must be the agent's call, not the
              // counter's."
              //
              // So: name it a scope check, say plainly that it does not stop
              // anything, and do not ask the agent to tell the user to run
              // /compact — post-turn compaction already runs on its own, so
              // that line put the agent in the position of announcing someone
              // else's job as a blocker.
              const _useStrong = _justCrossedCeiling || _pastCeilingAtCadence;
              const _scopePart =
                _shouldRemind || _shouldWarn || _justCrossedCeiling
                  ? _useStrong
                    ? `[scope check — step ${_scopeStep}, past the typical ${_naturalCeiling} for this task shape] This is NOT a limit and nothing will stop you: keep going until the task is actually done. It is a prompt to re-check scope. If the task IS complete, emit the final answer now. If it is not, carry on — prefer the simplest next step, and do not stop or report the task as blocked on account of this message. ${_baseReminder}`
                    : _shouldWarn
                      ? `[scope check — not a limit] ${_baseReminder}`
                      : _baseReminder
                  : null;
              const _reminder = _shouldRepeatReminder
                ? _scopePart
                  ? `${buildRepetitionReminder(_ceilingSessionId)}\n${_scopePart}`
                  : buildRepetitionReminder(_ceilingSessionId)
                : _scopePart!;
              const withReminder = stickyAttach(coalesced, _reminder);
              return withSteers({ messages: withReminder });
            }
            if (coalesced === stripped && stripped === stepMessages) return withSteers({});
            // Self-awareness note: tell the model compaction happened so it
            // knows earlier context was elided and can adjust its behavior.
            // Enhanced per EE anti-mù plan (docs/ee-anti-mu-compaction-plan.md Phase 2): include proactive
            // "task finished?", "compacted yet?", "EE checkpoint" so agent can self-assess and avoid mù
            // even when the top-level summary is not in its immediate focus (sub-agents, long loops).
            const _compactNote =
              compacted !== stripped
                ? (() => {
                    // Rec #2: turn the generic "high-value elided? use ee_query"
                    // prose into a concrete, actionable manifest of what was just
                    // stubbed (id/tool/size) — sourced from the elisions recorded
                    // by persistArtifact above — so the rehydrate round-trip is
                    // informed, not blind.
                    const _m = formatElisionManifest();
                    return `[context compacted at step ${sn} — older or low-value tool results rewritten to stubs to fit budget. High-value evidence (file reads, bash, your previous responses) is kept verbatim. ${buildCheckpointReminder(sn)}${_m ? ` ${_m}` : ""}]`;
                  })()
                : null;
            if (_compactNote) {
              return withSteers({ messages: stickyAttach(coalesced, _compactNote) });
            }
            return withSteers({ messages: coalesced });
          },
          ...resolveTemperatureParam(runtime, 0.7),
          ...turnMaxOutputTokensParam,
          ...(Object.keys(providerOpts).length > 0 ? { providerOptions: providerOpts } : {}),
          experimental_onStepStart: (event: unknown) => {
            remainingMainSteps--;
            stepNumber = getStepNumber(event, stepNumber + 1);
          },
          onStepFinish: (event) => {
            if (providerSignal.aborted) return;
            if (
              deps.executionRole === "orchestrator" &&
              event.content.some(
                (part) =>
                  part.type === "tool-result" &&
                  part.toolName.startsWith("flow_") &&
                  Object.hasOwn(tools, part.toolName),
              )
            )
              currentTurnFlowUsed = true;
            completedStepMessages = event.response.messages as ModelMessage[];
            const currentStep = getStepNumber(event, Math.max(stepNumber, 0));
            stepNumber = Math.max(stepNumber, currentStep);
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
                runtime.modelId,
                Object.keys(providerOpts).length > 0 ? extractProviderOptionsShape(providerOpts) : null,
              );
            }
            // Fix #8 — feed the assistant text emitted in this step into
            // the self-repetition detector. The slice covers everything
            // appended to `assistantText` since the previous step boundary;
            // a step with no text (pure tool call) records as empty, which
            // recordAssistantBurst treats as a no-op so the current run is
            // preserved across tool interludes.
            const _stepText = assistantText.slice(_assistantTextAtLastStep);
            _assistantTextAtLastStep = assistantText.length;
            recordAssistantBurst(_ceilingSessionId, _stepText);
          },
          onFinish: ({ finishReason }) => {
            if (providerSignal.aborted) return;
            _lastFinishReason = finishReason ?? null;
            // Task 2.6b — emit llm-done (agent-mode only).
            try {
              const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                | { emitEvent: (e: unknown) => void }
                | undefined;
              _ar?.emitEvent({
                t: "event",
                kind: "llm-done",
                correlationId: _topCallId,
                totalChars: assistantText.length,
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

        let _topTokenIndex = 0;
        let observedStepNumber = -1;
        const _wireProviderIdTop = runtime.modelInfo?.provider ?? "unknown";
        for await (const part of abortableStream(result.fullStream, providerSignal, `provider stream ${_topCallId}`, {
          type: "abort",
        })) {
          // AI SDK emits start before doStream resolves; this is not a provider byte.
          const providerPart = part.type !== "start" && part.type !== "start-step" && part.type !== "abort";
          if (providerPart) {
            if (chunksThisAttempt === 0)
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
            chunksThisAttempt++;
            chunksThisStep++;
          }
          // SDK can prepare the next request before its previous step tail is drained.
          if (part.type === "finish-step") chunksThisStep = 0;
          if (signal.aborted) {
            yield { type: "content", content: "\n\n[Cancelled]" };
            break;
          }

          if (wireDebug.enabled) {
            wireDebug.logChunk(_wireProviderIdTop, String(part.type ?? "unknown"), {
              hasText:
                typeof (part as { text?: string }).text === "string"
                  ? (part as { text: string }).text.length
                  : undefined,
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

          switch (part.type) {
            // SDK callbacks can run ahead of this consumer. Ordered lifecycle
            // parts ensure JSON observers flush text after receiving it.
            case "start-step":
              observedStepNumber++;
              notifyObserver(observer?.onStepStart, { stepNumber: observedStepNumber, timestamp: Date.now() });
              break;
            case "finish-step":
              notifyObserver(observer?.onStepFinish, {
                stepNumber: Math.max(observedStepNumber, 0),
                timestamp: Date.now(),
                finishReason: getFinishReason(part),
                usage: getUsage(part),
              });
              break;
            case "text-delta":
              stall.petProgress(); // real forward progress — reset the no-progress guard
              assistantText += part.text;
              // Task 2.6b — emit llm-token (agent-mode only; high-volume, default-off per Phase 4).
              try {
                const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                  | { emitEvent: (e: unknown) => void }
                  | undefined;
                _ar?.emitEvent({
                  t: "event",
                  kind: "llm-token",
                  correlationId: _topCallId,
                  delta: part.text,
                  tokenIndex: _topTokenIndex++,
                });
              } catch {
                /* best-effort */
              }
              yield { type: "content", content: part.text };
              break;

            case "reasoning-delta":
              reasoningPreview = `${reasoningPreview}${part.text}`.slice(-256);
              if (containsEncryptedReasoning(reasoningPreview)) {
                if (!encryptedReasoningHidden) {
                  encryptedReasoningHidden = true;
                  yield { type: "reasoning", content: "[Encrypted reasoning hidden]" };
                }
                break;
              }
              // P0 native observation: accumulate reasoning for intent context.
              deps.appendTurnAssistantReasoning(part.text);
              yield { type: "reasoning", content: part.text };
              break;

            case "tool-call": {
              stall.petProgress(); // real forward progress — reset the no-progress guard
              const tc = toToolCall(part);
              activeToolCalls.push(tc);
              // SAMR: track that Phase 1 produced tool calls → transition to Phase 2
              if (stepRouterPhase === "phase1") phase1HadToolCalls = true;

              // Response tool = the terminal final answer (identity execute;
              // the payload lives in the call args). Buffer it (longest-wins)
              // straight from the args and gate UI/DB/exec spam: cheap models
              // sometimes emit the response tool MANY times in ONE generation
              // (session 8d8f498268ed: 80× identical respond_general hedge in
              // one step). stopWhen only halts BETWEEN steps, so it can't stop
              // an in-step spam — this does. Surface only the first indicator;
              // if the model spams past the cap, finalize NOW with the
              // buffered answer instead of streaming out the degenerate step.
              if (tools[tc.function.name] && isResponseTool(tc.function.name)) {
                _responseToolEmitCount += 1;
                try {
                  const _payload = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
                  const _len = JSON.stringify(_payload).length;
                  if (_len > _pendingStructuredResponseLen) {
                    _pendingStructuredResponseLen = _len;
                    _pendingStructuredResponse = {
                      taskType: getResponseTaskType(tc.function.name) ?? tc.function.name,
                      data: _payload,
                    };
                  }
                } catch {
                  /* keep the prior buffered payload */
                }
                responseToolCalled = true;
                // Only the first response-tool call gets a UI indicator.
                if (_responseToolEmitCount === 1) {
                  yield { type: "tool_calls", toolCalls: [tc] };
                }
                if (_responseToolEmitCount >= RESPONSE_TOOL_SPAM_CAP && _pendingStructuredResponse) {
                  if (deps.session) {
                    try {
                      logInteraction(deps.session.id, "f6_synthesis", {
                        eventSubtype: "response_tool_spam_abort",
                        data: { emitted: _responseToolEmitCount, keptChars: _pendingStructuredResponseLen },
                      });
                    } catch (err) {
                      // Intentional ignore: telemetry must never break the turn; logged at debug.
                      logTelemetryFailure("f6_synthesis", err);
                    }
                  }
                  // Persist a clean turn (user + the single buffered answer)
                  // so history stays usable; the spam is dropped. Mirrors the
                  // tool-repetition abort: yield + done + return (do NOT await
                  // result.response — the stream is still spewing calls).
                  const _data = _pendingStructuredResponse.data as { response?: unknown };
                  const _answerText =
                    typeof _data.response === "string"
                      ? _data.response
                      : JSON.stringify(_pendingStructuredResponse.data);
                  try {
                    deps.appendCompletedTurn(userModelMessage, [
                      { role: "assistant", content: _answerText } as ModelMessage,
                    ]);
                  } catch (persistErr) {
                    console.error(
                      `[message-processor] response-tool-spam persist failed: ${(persistErr as Error)?.message}`,
                    );
                  }
                  yield {
                    type: "structured_response" as StreamChunk["type"],
                    structuredResponse: _pendingStructuredResponse,
                  };
                  yield { type: "done" };
                  return;
                }
                break; // response tools skip write-ahead/hooks/normal tool_calls yield
              }

              // EE PreToolUse hook: fire intercept before tool execution.
              {
                const turnAssistantReasoning = deps.getTurnAssistantReasoning();
                const intentContext: import("../hooks/types.js").PreToolIntentContext = {
                  ...(turnAssistantReasoning ? { assistantReasoningExcerpt: turnAssistantReasoning.slice(-200) } : {}),
                  ...(deps.priorWarningIdsInSession?.size > 0
                    ? {
                        priorWarningIdsInSession: Array.from(deps.priorWarningIdsInSession as Set<string>).slice(-20),
                      }
                    : {}),
                  ...(pilCtx.flowPhase ? { flowPhase: pilCtx.flowPhase } : {}),
                  ...(userMessage.slice(0, 200) ? { userGoalExcerpt: userMessage.slice(0, 200) } : {}),
                };
                const preInput: PreToolUseHookInput = {
                  hook_event_name: "PreToolUse",
                  tool_name: tc.function.name,
                  tool_input: JSON.parse(tc.function.arguments || "{}"),
                  session_id: deps.session?.id,
                  cwd: deps.bash.getCwd(),
                  ...(Object.keys(intentContext).length > 0 ? { intent_context: intentContext } : {}),
                };
                const preResult = await deps.fireHook(preInput, signal).catch(() => ({
                  blocked: false,
                  blockingErrors: [] as Array<{ command: string; stderr: string }>,
                  preventContinuation: false,
                  additionalContexts: [] as string[],
                  results: [] as import("../hooks/types.js").HookResult[],
                  eeMatches: [] as import("../hooks/types.js").EEMatchEntry[],
                }));
                for (const ctx of preResult.additionalContexts ?? []) {
                  yield { type: "content", content: `${ctx}\n` };
                }
                // Store structured EE matches for session guidance injection on next turn.
                for (const m of preResult.eeMatches ?? []) {
                  deps.sessionEEGuidance.set(m.id, {
                    toolName: m.toolName,
                    message: m.message,
                    why: m.why,
                    confidence: m.confidence,
                  });
                  // Cap at 30 entries — oldest first, trim when exceeded.
                  if (deps.sessionEEGuidance.size > 30) {
                    const firstKey = deps.sessionEEGuidance.keys().next().value;
                    if (firstKey !== undefined) deps.sessionEEGuidance.delete(firstKey);
                  }
                }
                // P0 native observation: track which principle IDs surfaced
                // this turn so the next intercept can dedup server-side.
                try {
                  const { getLastSurfacedState } = await import("../ee/intercept.js");
                  const { surfacedIds } = getLastSurfacedState();
                  for (const id of surfacedIds) deps.priorWarningIdsInSession.add(id);
                  // Cap memory: keep only most-recent 100 IDs.
                  if (deps.priorWarningIdsInSession.size > 100) {
                    const arr = Array.from(deps.priorWarningIdsInSession);
                    deps.setPriorWarningIdsInSession(new Set(arr.slice(-100)));
                  }
                } catch {
                  /* fail-open */
                }
              }

              // Pitfall 9: log the pending call so reconcile() can recover any
              // staged .tmp files if the process is killed before tool-result.
              if (deps.pendingCalls) {
                const turnId = deps.session?.id ?? "anon";
                const callId = stableCallId(turnId, tc.function.name, tc.function.arguments);
                // Phase 0: predictStagedPaths = [] for all tools (refined in Phase 1).
                void deps.pendingCalls.begin({ call_id: callId, tool_name: tc.function.name }).catch(() => {});
                // Attach callId to the ToolCall so tool-result can end it.
                (tc as ToolCall & { _pendingCallId?: string })._pendingCallId = callId;
              }

              // Phase A4: write-ahead persistence — insert a pending row into
              // tool_calls BEFORE executing the tool. If the stream throws
              // mid-call (e.g. provider 5xx, abort, network drop), this row
              // remains as `pending` so `usage forensics` can show the args
              // the model passed. The post-stream appendMessages() path
              // (INSERT OR IGNORE + UPDATE) will finalize this row to
              // `completed` once the turn settles normally.
              if (deps.sessionStore && deps.session) {
                // Predicted assistant seq: user message + assistant message
                // are appended atomically by appendCompletedTurn().
                // getNextMessageSequence() returns the seq the user message
                // will get; the assistant message is the next one after.
                let predictedSeq = -1;
                try {
                  predictedSeq = getNextMessageSequence(deps.session.id) + 1;
                } catch {
                  /* fail-open — leave predictedSeq=-1; post-stream UPDATE corrects it */
                }
                persistToolCallWriteAhead(
                  deps.session.id,
                  predictedSeq,
                  tc.id,
                  tc.function.name,
                  tc.function.arguments || "{}",
                );
              }
              notifyObserver(observer?.onToolStart, {
                toolCall: tc,
                timestamp: Date.now(),
              });
              // Interaction log: tool call start
              try {
                if (deps.session) {
                  logInteraction(deps.session.id, "tool_call", {
                    eventSubtype: tc.function.name,
                    data: {
                      toolCallId: tc.id,
                      argsPreview: tc.function.arguments.slice(0, 200),
                    },
                  });
                }
              } catch {
                /* fail-open */
              }
              yield { type: "tool_calls", toolCalls: [tc] };
              break;
            }

            case "tool-result": {
              const tc: ToolCall = {
                id: part.toolCallId,
                type: "function",
                function: { name: part.toolName, arguments: JSON.stringify(part.input ?? {}) },
              };
              let tr = toToolResult(part.output, part.toolName);

              // Vision Bridge: proxy image-bearing tool results for text-only models (any tool, not just MCP)
              try {
                const bridgeResult = await bridgeMcpToolResult(
                  part.toolName,
                  tr.output,
                  turnModelId,
                  signal,
                  part.toolCallId,
                  deps.session?.id,
                );
                if (bridgeResult.proxied) {
                  tr = {
                    ...tr,
                    output:
                      typeof bridgeResult.output === "string"
                        ? bridgeResult.output
                        : JSON.stringify(bridgeResult.output),
                  };
                  yield { type: "content", content: `[Vision Bridge: image → text for ${turnModelId}]\n` };
                }
              } catch (err) {
                console.error("[Agent:visionBridge] failed to process image for tool result", err);
              }

              // Safety-block intercept: when bash.execute returns a
              // "BLOCKED (...):" error, surface an askcard to the user via
              // deps.askSafetyOverride. If allowed, rewrite the output as a
              // success so the model knows the command was approved (it may
              // retry on the next turn). The approved command is stored in
              // the global __muonroiSafetyApproved map so registry.ts's
              // bash.execute bypasses the block on the retry.
              const _outputText = [tr.output, tr.error].filter((x): x is string => typeof x === "string").join("\n");
              const _parsedBlock = parseSafetyBlock(_outputText);
              if (_parsedBlock && part.toolName === "bash") {
                const _blockKind = _parsedBlock.kind;
                const _blockReason = _parsedBlock.reason;
                const _command =
                  typeof part.input === "object" && part.input != null
                    ? String((part.input as Record<string, unknown>).command ?? "")
                    : "";

                // empty-bash: auto-block without askcard.
                // The BLOCKED error from registry.ts already steers the agent
                // to self-correct. Showing an askcard adds user friction for
                // no benefit (empty bash calls are never intentional) and
                // wastes a turn of user interaction per strike.
                if (_blockKind === "empty-bash") {
                  tr = { ...tr, success: false, error: _outputText, output: _outputText };
                } else {
                  // yolo mode auto-approves lower-severity blocks (git-safety /
                  // dangerous) so "don't ask me" actually stops asking — but a
                  // catastrophic, irreversible command STILL shows the askcard,
                  // even in yolo. Everything else surfaces the interactive
                  // safety-override card via deps.askSafetyOverride (registered
                  // by the TUI); when no handler is wired (headless / batch),
                  // that resolves to { action: "block" }, preserving the
                  // backward-compatible hard-stop for non-interactive runs.
                  let _verdict: SafetyOverrideVerdict;
                  if (shouldAutoAllowYolo(_blockKind, deps.permissionMode)) {
                    _verdict = { action: "allow-once" };
                    yield {
                      type: "content",
                      content: `[yolo: auto-approved blocked command: ${_blockKind}]\n`,
                    };
                  } else {
                    _verdict = deps.askSafetyOverride
                      ? await deps.askSafetyOverride({
                          kind: _blockKind,
                          toolName: part.toolName,
                          blockedItem: _command,
                          reason: _blockReason,
                          source: "bash.execute",
                        })
                      : { action: "block" as const };
                  }
                  if (_verdict.action === "allow-once" || _verdict.action === "allow-session") {
                    // Store approval so registry.ts can bypass the block on retry.
                    const _globalSafety = globalThis as typeof globalThis & {
                      __muonroiSafetyApproved?: Map<string, { kind: "once" | "session"; command: string }>;
                    };
                    if (!_globalSafety.__muonroiSafetyApproved) {
                      _globalSafety.__muonroiSafetyApproved = new Map();
                    }
                    _globalSafety.__muonroiSafetyApproved.set(part.toolCallId, {
                      kind: _verdict.action === "allow-session" ? "session" : "once",
                      command: _command,
                    });
                    // Rewrite tool result as success so the stream continues
                    // without an error. The model will see "Approved: ..." and
                    // may retry the tool call on the next turn, at which point
                    // registry.ts will see the approval and actually run it.
                    tr = { ...tr, success: true, output: `Approved (${_verdict.action}): ${_blockReason}` };
                    yield {
                      type: "content",
                      content: `[User approved blocked command: ${_blockKind} — ${_verdict.action}]\n`,
                    };
                  }
                  if (_verdict.action === "block") {
                    tr = { ...tr, success: false, error: _outputText, output: _outputText };
                  }
                }
              }

              // Capture into the stall-rescue digest before any further
              // processing — if the stream stalls after this, these outputs
              // are all we have to synthesize a final answer from.
              pushStallToolResult(
                turnToolResults,
                part.toolName,
                typeof tr.output === "string" ? tr.output : JSON.stringify(tr.output),
              );

              // Pitfall 9: settle the pending call log entry.
              if (deps.pendingCalls) {
                const pending = activeToolCalls.find((t) => t.id === part.toolCallId);
                const callId = (pending as ToolCall & { _pendingCallId?: string })?._pendingCallId;
                if (callId) {
                  const endStatus = signal.aborted ? "aborted" : "settled";
                  void deps.pendingCalls.end(callId, endStatus).catch(() => {});
                }
              }
              // EE PostToolUse hook: fire-and-forget after tool execution.
              {
                const postInput: PostToolUseHookInput = {
                  hook_event_name: "PostToolUse",
                  tool_name: part.toolName,
                  tool_input: (part.input as Record<string, unknown>) ?? {},
                  tool_output:
                    typeof tr.output === "string"
                      ? { text: tr.output }
                      : ((tr.output as unknown as Record<string, unknown>) ?? {}),
                  session_id: deps.session?.id,
                  cwd: deps.bash.getCwd(),
                };
                await deps.fireHook(postInput, signal).catch((err: any) => {
                  console.error("[Agent:PostToolUse hook] failed", err);
                });
              }

              // Response tool: yield as structured_response instead of tool_result.
              // AI SDK v5 wraps tool outputs as `{type:"json", value:{...}}`; unwrap
              // to expose the schema-shaped payload to the UI renderer.
              if (isResponseTool(part.toolName)) {
                responseToolCalled = true;
                // Payload was already buffered (longest-wins) from the
                // tool-CALL args above; re-buffer from the executed result as
                // a fallback (unwraps the AI-SDK `{type:"json",value}` shape).
                // Counting + the spam cap live in the tool-call branch.
                const taskType = getResponseTaskType(part.toolName);
                const rawOutput = part.output as unknown;
                const unwrapped =
                  rawOutput && typeof rawOutput === "object" && (rawOutput as { type?: string }).type === "json"
                    ? ((rawOutput as { value?: unknown }).value ?? {})
                    : (rawOutput ?? {});
                const _len = JSON.stringify(unwrapped ?? {}).length;
                if (_len > _pendingStructuredResponseLen) {
                  _pendingStructuredResponseLen = _len;
                  _pendingStructuredResponse = {
                    taskType: taskType ?? part.toolName,
                    data: unwrapped as Record<string, unknown>,
                  };
                }
                notifyObserver(observer?.onToolFinish, { toolCall: tc, toolResult: tr, timestamp: Date.now() });
                break;
              }

              notifyObserver(observer?.onToolFinish, {
                toolCall: tc,
                toolResult: tr,
                timestamp: Date.now(),
              });
              // Interaction log: tool result.
              // Phase 5 BUG-J — for edit/write/update tools, persist the
              // structured diff (file_path, +N/-M counts, isNew flag, and
              // a bounded patch preview) so forensics queries can audit
              // what actually changed in each turn without re-reading
              // git history. Earlier the log only had the summary string
              // ("Edited X (+1 -1)") — the patch text was lost.
              try {
                if (deps.session) {
                  const outputPreview =
                    typeof tr.output === "string" ? tr.output.slice(0, 200) : JSON.stringify(tr.output).slice(0, 200);
                  const _trWithDiff = tr as {
                    diff?: { filePath: string; additions: number; removals: number; patch: string; isNew: boolean };
                  };
                  const diffMeta =
                    _trWithDiff.diff &&
                    (tc.function.name === "edit_file" ||
                      tc.function.name === "write_file" ||
                      tc.function.name === "update_file")
                      ? {
                          filePath: _trWithDiff.diff.filePath,
                          additions: _trWithDiff.diff.additions,
                          removals: _trWithDiff.diff.removals,
                          isNew: _trWithDiff.diff.isNew,
                          // Cap at 4000 chars — enough to inspect small/medium
                          // edits without ballooning the SQLite row. Large
                          // refactors get truncated with a tail marker so
                          // readers know the patch is partial.
                          patchPreview:
                            _trWithDiff.diff.patch.length > 4000
                              ? `${_trWithDiff.diff.patch.slice(0, 4000)}\n…[truncated]`
                              : _trWithDiff.diff.patch,
                        }
                      : undefined;
                  logInteraction(deps.session.id, "tool_result", {
                    eventSubtype: tc.function.name,
                    data: {
                      success: tr.success,
                      outputPreview,
                      ...(tr.preview ? { preview: true } : {}),
                      ...(diffMeta ? { diff: diffMeta } : {}),
                    },
                  });
                }
              } catch (error) {
                logger.file("warn", "storage", "Tool result diagnostic write failed", {
                  tool: tc.function.name,
                  error,
                });
              }
              // Durably record the finished call NOW, not at turn end. If the
              // turn is aborted later (idle watchdog on a wedged tool), the
              // end-of-turn appendMessages never runs and every result already
              // produced would be lost — session 7ec700df5589 ended with 9
              // tool_calls stuck 'pending' and 0 tool_results despite 8 recorded
              // successes. appendMessages stays authoritative and overwrites this.
              if (deps.sessionStore && deps.session) {
                persistToolResultWriteAhead(deps.session.id, part.toolCallId, {
                  success: tr.success,
                  ...(tr.preview ? { preview: true } : {}),
                  output: tr.output,
                  error: tr.error,
                });
              }
              yield { type: "tool_result", toolCall: tc, toolResult: tr };
              // Reset tool-repetition counter on any non-error result. A
              // successful call between two failures of the same shape is
              // progress and should not accumulate toward the abort gate.
              if (tr.success) {
                recordToolRepetitionSuccess(deps.session?.id ?? null);
              }
              // todo_write side-effect: surface the task list to the UI via a
              // dedicated chunk so the sticky checklist panel can re-render
              // without parsing tool args itself. Skipped when the snapshot
              // doesn't parse (malformed args) so the UI is never poisoned.
              if (tr.success && (tc.function.name === "todo_write" || tc.function.name.startsWith("flow_"))) {
                try {
                  // A flow_* call means the workflow plan IS the checklist. A
                  // todo_write does not: preferring the CWD's `.planning/PLAN.md`
                  // there replaced the model's own todos with whatever plan the
                  // repo happens to carry.
                  const { getTaskListSnapshotFromFlow } = require("../workflow/phase-sync.js");
                  const snap = tc.function.name.startsWith("flow_")
                    ? getTaskListSnapshotFromFlow(deps.bash.getCwd())
                    : null;
                  if (snap) {
                    yield { type: "task_list_update", taskListSnapshot: snap };
                  } else if (tc.function.name === "todo_write") {
                    const snapLegacy = snapshotFromTodoWriteArgs(tc.function.arguments);
                    if (snapLegacy) yield { type: "task_list_update", taskListSnapshot: snapLegacy };
                  }
                } catch (err) {
                  logger.error("orchestrator", "task-list snapshot failed; falling back to todo_write args", {
                    tool: tc.function.name,
                    message: (err as Error)?.message,
                  });
                  if (tc.function.name === "todo_write") {
                    const snapLegacy = snapshotFromTodoWriteArgs(tc.function.arguments);
                    if (snapLegacy) yield { type: "task_list_update", taskListSnapshot: snapLegacy };
                  }
                }
              }
              break;
            }

            case "tool-error": {
              // AI SDK emits this when tool execution throws/aborts before
              // producing a tool-result. Without this branch, the tool_call
              // log row has no matching tool_result and the EE judge never
              // sees the failure → silent ~1.6% pairing leak in prod DB.
              const errPart = part as {
                type: "tool-error";
                toolCallId: string;
                toolName: string;
                input?: unknown;
                error: unknown;
              };
              const tc: ToolCall = {
                id: errPart.toolCallId,
                type: "function",
                function: { name: errPart.toolName, arguments: JSON.stringify(errPart.input ?? {}) },
              };
              const errMsg =
                errPart.error instanceof Error
                  ? errPart.error.message
                  : typeof errPart.error === "string"
                    ? errPart.error
                    : JSON.stringify(errPart.error);
              const tr = { success: false, output: `[tool-error] ${errMsg}` };

              // A respond_* (response) tool that ERRORED still carries the
              // model's terminal answer in its call args — for response tools
              // execution is identity, so an execution failure is usually a
              // post-processing issue and the payload is intact. Recover it so
              // the turn is not left empty (textLength:0) and the answer is not
              // swallowed on turn-finalize. Mirrors the tool-call / tool-result
              // buffering above.
              if (isResponseTool(errPart.toolName)) {
                if (!_pendingStructuredResponse && errPart.input && typeof errPart.input === "object") {
                  const data = errPart.input as Record<string, unknown>;
                  const _len = JSON.stringify(data).length;
                  if (_len > _pendingStructuredResponseLen) {
                    _pendingStructuredResponseLen = _len;
                    _pendingStructuredResponse = {
                      taskType: getResponseTaskType(errPart.toolName) ?? errPart.toolName,
                      data,
                    };
                  }
                }
                if (!_pendingStructuredResponse) {
                  // Nothing recoverable (args never parsed). Do NOT suppress F6
                  // synthesis — let it produce a visible prose answer instead
                  // of an empty turn.
                  responseToolCalled = false;
                }
              }

              // Settle pending-call ledger so we don't leak stale .tmp files.
              if (deps.pendingCalls) {
                const pending = activeToolCalls.find((t) => t.id === errPart.toolCallId);
                const callId = (pending as ToolCall & { _pendingCallId?: string })?._pendingCallId;
                if (callId) void deps.pendingCalls.end(callId, "settled").catch(() => {});
              }

              // Phase A4: mark the write-ahead tool_calls row as `errored`.
              // The post-stream appendMessages() path does NOT see tool-error
              // parts in the assistant message content (the SDK doesn't emit
              // them there), so without this explicit update the row would
              // remain `pending` after a clean tool failure.
              if (deps.session) {
                markToolCallErrored(deps.session.id, errPart.toolCallId, errMsg);
              }

              // Fire PostToolUseFailure so EE judge can record IGNORED outcome.
              {
                const failInput: PostToolUseFailureHookInput = {
                  hook_event_name: "PostToolUseFailure",
                  tool_name: errPart.toolName,
                  tool_input: (errPart.input as Record<string, unknown>) ?? {},
                  error: errMsg,
                  session_id: deps.session?.id,
                  cwd: deps.bash.getCwd(),
                };
                await deps.fireHook(failInput, signal).catch(hookFailed("PostToolUseFailure", deps.session?.id));
              }

              try {
                if (deps.session) {
                  logInteraction(deps.session.id, "tool_result", {
                    eventSubtype: errPart.toolName,
                    data: { success: false, error: errMsg.slice(0, 500), reason: "tool-error" },
                  });
                }
              } catch (logErr) {
                console.error(`[message-processor] interaction-log tool_result failed: ${(logErr as Error)?.message}`);
              }

              notifyObserver(observer?.onToolFinish, { toolCall: tc, toolResult: tr, timestamp: Date.now() });
              yield { type: "tool_result", toolCall: tc, toolResult: tr };

              // Tool-call perseveration guard. After N consecutive identical
              // (toolName, args, error) triples, abort the streaming loop
              // before TPM rate limits do (session 080fe2fcbf24).
              const repetition = recordToolRepetitionError(
                deps.session?.id ?? null,
                errPart.toolName,
                errPart.input,
                errMsg,
              );
              if (repetition.shouldAbort) {
                const abortMsg = buildToolRepetitionAbortMessage(errPart.toolName, repetition.runLength, errMsg);
                try {
                  if (deps.session) {
                    logInteraction(deps.session.id, "error", {
                      eventSubtype: "tool_repetition_abort",
                      data: {
                        toolName: errPart.toolName,
                        runLength: repetition.runLength,
                        errorPreview: errMsg.slice(0, 200),
                      },
                    });
                  }
                } catch (logErr) {
                  console.error(
                    `[message-processor] interaction-log tool_repetition_abort failed: ${(logErr as Error)?.message}`,
                  );
                }
                notifyObserver(observer?.onError, { message: abortMsg, timestamp: Date.now() });
                yield { type: "error", content: abortMsg, isAuthError: false };
                yield { type: "done" };
                return;
              }
              break;
            }

            case "tool-approval-request": {
              // Unreachable by construction: every executable tool gets
              // needsApproval=false in the wrap loop above, because approval is
              // host-owned inside execute (tool-approval.ts). An SDK approval ends
              // the loop with a tool-call this host cannot resume (the old
              // "[Payment approved]" resume dropped it — no tool-result ever
              // reached the model), so if a tool ever slips through, say so.
              const approvalPart = part as unknown as { toolCall?: { toolCallId?: string; toolName?: string } };
              const pausedTool = approvalPart.toolCall?.toolName ?? "unknown";
              logger.error("orchestrator", "Unexpected SDK tool-approval-request — host cannot resume it", {
                toolName: pausedTool,
                toolCallId: approvalPart.toolCall?.toolCallId,
                sessionId: deps.session?.id,
              });
              yield {
                type: "error",
                content: `Internal error: tool ${pausedTool} paused for an SDK approval this CLI cannot resume; the call did not run.`,
                isAuthError: false,
              };
              break;
            }

            case "error": {
              // F6b: a TRANSIENT error delivered as a stream PART (e.g. a provider
              // 5xx / dropped socket surfaced mid-loop after a tool step) otherwise
              // BYPASSES the thrown-error transient-retry path below — the turn would
              // surface the error and stop instead of retrying a flaky transient
              // (observed live: SiliconFlow 500 error-part ended a multi-step turn).
              // Route it through the SAME bounded budget (shared streamRetryCount /
              // MAX_STREAM_RETRIES) and the same no-content guard, so an error-part
              // and a thrown error behave identically. (A 2026-06-20 council debate
              // independently endorsed bounded auto-retry for exactly this case.)
              {
                const { transient: _partTransient } = classifyStreamError(part.error);
                if (
                  _partTransient &&
                  !assistantText.trim() &&
                  streamRetryCount < MAX_STREAM_RETRIES &&
                  !signal.aborted &&
                  !stallTriggered
                ) {
                  streamRetryCount++;
                  // Exponential backoff: 500 → 8000 ms with ±25% jitter (mirrors the
                  // thrown-error path).
                  const baseMs = 500;
                  const expMs = Math.min(baseMs * 4 ** (streamRetryCount - 1), 8_000);
                  const spread = expMs * 0.25;
                  let nextDelayMs = Math.round(expMs + (Math.random() * 2 - 1) * spread);
                  // A rate limit delivered as an error PART (the request was
                  // accepted, then refused in-stream) never reaches the gate's
                  // 429 retry, which only sees rejected requests. An 8 s ceiling
                  // cannot outlast a per-minute window, so wait on the rate-limit
                  // schedule and publish the shared cooldown — the background
                  // agents on the same account then hold too.
                  const _rateLimited = isRateLimitError(part.error) && !isRateLimitRetryExhausted(part.error);
                  if (_rateLimited) {
                    const _proposal = {
                      proposedMs: rateLimitBackoffMs(streamRetryCount),
                      hintMs: retryAfterMsFromError(part.error),
                    };
                    const _provider = runtime.modelInfo?.provider;
                    nextDelayMs = _provider
                      ? await noteProviderRateLimited(_provider, _proposal)
                      : (_proposal.hintMs ?? _proposal.proposedMs);
                  }
                  const errName = part.error instanceof Error ? part.error.name : "Error";
                  const errMsg = part.error instanceof Error ? part.error.message : String(part.error);
                  try {
                    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                      | { emitEvent: (e: unknown) => void }
                      | undefined;
                    _ar?.emitEvent({
                      t: "event",
                      kind: "stream-retry",
                      attempt: streamRetryCount,
                      maxAttempts: MAX_STREAM_RETRIES + 1,
                      errorName: errName,
                      errorMessage: errMsg,
                      nextDelayMs,
                    });
                  } catch (err) {
                    // Intentional ignore: telemetry must never break the turn; logged at debug.
                    logTelemetryFailure("stream_retry", err);
                  }
                  try {
                    if (deps.session) {
                      logInteraction(deps.session.id, "stream_retry", {
                        data: {
                          attempt: streamRetryCount,
                          maxAttempts: MAX_STREAM_RETRIES + 1,
                          errorName: errName,
                          errorMessage: errMsg.slice(0, 200),
                          nextDelayMs,
                          source: "error-part",
                        },
                      });
                    }
                  } catch (logErr) {
                    console.error(`[message-processor] error-part retry log failed: ${(logErr as Error)?.message}`);
                  }
                  // An announced rate-limit wait is not a stall: keep the
                  // watchdogs from firing on it (same counter the gate uses).
                  if (_rateLimited) beginProviderBackoff();
                  try {
                    await new Promise<void>((resolve) => setTimeout(resolve, nextDelayMs));
                  } finally {
                    if (_rateLimited) endProviderBackoff();
                  }
                  if (!signal.aborted) {
                    continue streamAttempt;
                  }
                }
              }
              // F6b-2: a TRANSIENT error-part that arrives AFTER content/tool steps
              // (F6b's no-content guard above skipped it — assistantText/tools already
              // flowed). Try to graft the COMPLETED steps onto history and re-issue, so
              // a flaky 5xx after a tool step RESUMES instead of ending the turn (the
              // observed Cycle-1 "fail liên tục" case: read big file → finish-step → 500).
              // SAFE by construction: if result.response can't yield the completed steps
              // (it rejects on a hard stream error), _appended stays 0 and we fall through
              // to surface the error — identical to prior behavior. No tool re-run: the
              // completed steps are grafted onto history, not replayed. Shares the
              // mid-loop recovery budget (midLoopStallRetryCount / maxStallRetries).
              {
                const { transient: _contTransient } = classifyStreamError(part.error);
                if (_contTransient && midLoopStallRetryCount < maxStallRetries && !signal.aborted && !stallTriggered) {
                  let _appended = 0;
                  try {
                    const _resp = (
                      completedStepMessages.length
                        ? { messages: completedStepMessages }
                        : await Promise.race([
                            result.response,
                            new Promise((_r, rej) => setTimeout(() => rej(new Error("response-timeout")), 3_000)),
                          ])
                    ) as { messages: ModelMessage[] };
                    const _gen = sanitizeModelMessages(scrubImagePayloadsInMessages(_resp.messages)) as ModelMessage[];
                    for (const _m of _gen) {
                      // Grafted, not persisted (persisting grafts: backlog): seq null keeps alignment.
                      deps.conversation.append(_m, null);
                      _appended++;
                    }
                  } catch (respErr) {
                    console.error(
                      `[message-processor] error-part continuation: completed steps unavailable: ${(respErr as Error)?.message}`,
                    );
                  }
                  if (_appended > 0) {
                    midLoopStallRetryCount++;
                    const _contBackoff = stallRepromptBackoffMs(midLoopStallRetryCount);
                    const _errName = part.error instanceof Error ? part.error.name : "Error";
                    const _errMsg = part.error instanceof Error ? part.error.message : String(part.error);
                    try {
                      const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                        | { emitEvent: (e: unknown) => void }
                        | undefined;
                      _ar?.emitEvent({
                        t: "event",
                        kind: "stream-retry",
                        attempt: midLoopStallRetryCount,
                        maxAttempts: maxStallRetries + 1,
                        errorName: _errName,
                        errorMessage: "transient error-part after tool step — resuming from completed steps",
                        nextDelayMs: _contBackoff,
                      });
                      _ar?.emitEvent({
                        t: "event",
                        kind: "toast",
                        level: "warning",
                        text: `Transient error mid-task — resuming (attempt ${midLoopStallRetryCount}/${maxStallRetries})…`,
                      });
                    } catch (err) {
                      // Intentional ignore: telemetry must never break the turn; logged at debug.
                      logTelemetryFailure("toast", err);
                    }
                    try {
                      if (deps.session) {
                        logInteraction(deps.session.id, "stream_retry", {
                          data: {
                            attempt: midLoopStallRetryCount,
                            maxAttempts: maxStallRetries + 1,
                            errorName: _errName,
                            errorMessage: `${_errMsg.slice(0, 160)} — resumed from completed steps`,
                            appendedMessages: _appended,
                            nextDelayMs: _contBackoff,
                            source: "error-part-continuation",
                          },
                        });
                      }
                    } catch (logErr) {
                      console.error(
                        `[message-processor] error-part continuation log failed: ${(logErr as Error)?.message}`,
                      );
                    }
                    await new Promise<void>((resolve) => setTimeout(resolve, _contBackoff));
                    if (!signal.aborted) {
                      continue streamAttempt;
                    }
                  }
                }
              }
              const authError = isAuthenticationError(part.error);
              const friendly = humanizeApiError(part.error, {
                modelId: runtime.modelId,
                providerId: runtime.modelInfo?.provider,
              });
              const forensics = summarizeApiErrorForLog(part.error);
              notifyObserver(observer?.onError, {
                message: friendly,
                timestamp: Date.now(),
              });
              // Interaction log: error + forensics envelope so opaque
              // provider 4xx ("parameter is invalid" / unknown 400s) leave
              // an actionable wire-level trace without needing a repro.
              try {
                if (deps.session) {
                  logInteraction(deps.session.id, "error", {
                    eventSubtype: authError ? "auth" : "api",
                    data: {
                      message: friendly.slice(0, 200),
                      ...(forensics ? { forensics } : {}),
                    },
                  });
                }
              } catch (logErr) {
                console.error(`[message-processor] interaction-log error failed: ${(logErr as Error)?.message}`);
              }
              // Flip the write-ahead user row off `pending`, the same way the
              // THROWN-error path does (see the `markMessageErrored` call in this
              // function's outer catch). Without it an error delivered as a stream
              // PART left the row `pending` forever — indistinguishable in
              // forensics from "stream still in flight" (session 1096fc59144c).
              // Safe to do here rather than at end-of-turn: `appendMessages`
              // upserts `status='completed'`, so if a later step still salvages
              // text for this turn the row is corrected on the way out.
              if (deps.session && userWriteAheadSeq != null && !assistantText.trim()) {
                try {
                  markMessageErrored(deps.session.id, userWriteAheadSeq);
                } catch (markErr) {
                  console.error(`[message-processor] mark-errored failed: ${(markErr as Error)?.message}`);
                }
              }
              yield {
                type: "error",
                content: friendly,
                isAuthError: authError,
              };
              break;
            }

            case "abort":
              // A stall-watchdog abort arrives here as an "abort" stream part
              // (the SDK surfaces it as a part, not a throw). Distinguish it
              // from a genuine user cancel — which is caught at the top of the
              // loop via `signal.aborted` — and surface it as a visible error
              // instead of a benign "[Cancelled]" so a hung provider no longer
              // looks like a silent freeze.
              if (stallTriggered) {
                // Time-to-first-byte stall (no real chunk this attempt): the
                // socket wedged before any output — re-issue the SAME request
                // rather than giving up. Bounded by maxStallRetries; never
                // fires once tools ran or text flowed (planStallReprompt gate).
                const _stallBackoff = planStallReprompt();
                if (_stallBackoff != null) {
                  stall.dispose();
                  await new Promise<void>((r) => setTimeout(r, _stallBackoff));
                  if (!signal.aborted) {
                    stallTriggered = false;
                    continue streamAttempt;
                  }
                }
                // Mid-loop dead-socket CONTINUATION (distinct from the TTFB
                // re-prompt above): the watchdog fired AFTER earlier steps ran
                // (chunksThisAttempt > 0) but the in-flight step produced zero
                // bytes (chunksThisStep === 0) — a single wedged inter-step
                // socket (xai/grok-build-0.1 mid-investigation, session
                // 247a0cea2eac), not a down backend. The TTFB re-prompt can't
                // recover this (its zero-chunks gate refuses, since restarting
                // the whole request would re-run the tools that already ran).
                // Instead, append the COMPLETED steps' generated messages
                // (assistant tool-calls + their tool-results) to history and
                // re-issue streamText: with the results already in context, no
                // tool re-runs and no text duplicates, so this is safe even for
                // write/commit tools. Falls through to the rescue path if the
                // completed steps can't be recovered.
                if (
                  shouldContinueAfterMidLoopStall({
                    stallTriggered,
                    chunksThisAttempt,
                    chunksThisStep,
                    retryCount: midLoopStallRetryCount,
                    maxRetries: maxStallRetries,
                    aborted: signal.aborted,
                  })
                ) {
                  let _appended = 0;
                  try {
                    // result.response settles fast here (the stream was already
                    // aborted via stall.signal). Race a short timeout so a
                    // doubly-wedged provider can't re-hang the recovery itself.
                    const _resp = (
                      completedStepMessages.length
                        ? { messages: completedStepMessages }
                        : await Promise.race([
                            result.response,
                            new Promise((_r, rej) => setTimeout(() => rej(new Error("response-timeout")), 3_000)),
                          ])
                    ) as { messages: ModelMessage[] };
                    const _gen = sanitizeModelMessages(scrubImagePayloadsInMessages(_resp.messages)) as ModelMessage[];
                    for (const _m of _gen) {
                      // Grafted, not persisted (persisting grafts: backlog): seq null keeps alignment.
                      deps.conversation.append(_m, null);
                      _appended++;
                    }
                  } catch (respErr) {
                    console.error(
                      `[message-processor] mid-loop stall continuation: completed steps unavailable: ${(respErr as Error)?.message}`,
                    );
                  }
                  // A re-issue with zero preserved steps would restart from the
                  // original prompt and re-run every tool — only continue when
                  // the completed steps were actually grafted onto history.
                  if (_appended > 0) {
                    midLoopStallRetryCount++;
                    const _midBackoff = stallRepromptBackoffMs(midLoopStallRetryCount);
                    try {
                      const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                        | { emitEvent: (e: unknown) => void }
                        | undefined;
                      _ar?.emitEvent({
                        t: "event",
                        kind: "stream-retry",
                        attempt: midLoopStallRetryCount,
                        maxAttempts: maxStallRetries + 1,
                        errorName: "TimeoutError",
                        errorMessage: "provider-stall (mid-loop) — resuming from completed steps",
                        nextDelayMs: _midBackoff,
                      });
                      _ar?.emitEvent({
                        t: "event",
                        kind: "toast",
                        level: "warning",
                        text: `Model stalled mid-task — resuming (attempt ${midLoopStallRetryCount}/${maxStallRetries})…`,
                      });
                    } catch (emitErr) {
                      console.error(
                        `[message-processor] mid-loop continuation telemetry failed: ${(emitErr as Error)?.message}`,
                      );
                    }
                    try {
                      if (deps.session) {
                        logInteraction(deps.session.id, "stream_retry", {
                          data: {
                            attempt: midLoopStallRetryCount,
                            maxAttempts: maxStallRetries + 1,
                            errorName: "provider-stall-midloop",
                            errorMessage: "no byte on inter-step request — resumed from completed steps",
                            appendedMessages: _appended,
                            nextDelayMs: _midBackoff,
                          },
                        });
                      }
                    } catch (logErr) {
                      console.error(
                        `[message-processor] mid-loop continuation log failed: ${(logErr as Error)?.message}`,
                      );
                    }
                    stall.dispose();
                    await new Promise<void>((r) => setTimeout(r, _midBackoff));
                    if (!signal.aborted) {
                      stallTriggered = false;
                      continue streamAttempt;
                    }
                  }
                }
                stall.dispose();
                // A response tool already produced the terminal structured
                // answer (buffered from its call args) before the provider
                // stalled on a LATER step. Surface it and finish cleanly —
                // never bury the model's actual answer behind a "not
                // responding" error. Root cause of the "respond_* indicator
                // shows but no answer block renders" report: this stall-abort
                // path returned before the post-loop structured_response yield,
                // dropping the captured answer. A response tool is terminal,
                // so there is nothing to rescue — just emit what we have.
                if (_pendingStructuredResponse) {
                  if (!streamOk) {
                    try {
                      const _d = _pendingStructuredResponse.data as { response?: unknown };
                      const _ans =
                        typeof _d.response === "string" ? _d.response : JSON.stringify(_pendingStructuredResponse.data);
                      deps.appendCompletedTurn(userModelMessage, [
                        { role: "assistant", content: _ans } as ModelMessage,
                      ]);
                      streamOk = true;
                    } catch (persistErr) {
                      console.error(
                        `[message-processor] stall+response-tool persist failed: ${(persistErr as Error)?.message}`,
                      );
                    }
                  }
                  yield {
                    type: "structured_response" as StreamChunk["type"],
                    structuredResponse: _pendingStructuredResponse,
                  };
                  yield { type: "done" };
                  return;
                }
                // Best-effort answer rescue: a turn that already ran tools but
                // stalled before the final synthesis would otherwise return
                // ONLY "Model not responding", discarding all that work (live
                // obs 2026-06-04, deepseek session 734e65cffdf6: 67 tool calls
                // → user got nothing). Make ONE guarded forced-finalize call
                // over the gathered tool outputs. forcedFinalize has its own
                // stall timeout, so a still-dead provider just falls through.
                let _rescued: string | null = null;
                if (turnToolResults.length > 0 && !toolActivityExpired && remainingMainSteps > 0) {
                  try {
                    const _userText =
                      typeof userModelMessage?.content === "string"
                        ? userModelMessage.content
                        : JSON.stringify(userModelMessage?.content ?? "");
                    _rescued = await attemptStallRescue({
                      baseMessages: _topMessagesForCall as unknown[],
                      userText: _userText.slice(0, 4000),
                      toolResults: turnToolResults,
                      system: typeof systemForModel === "string" ? systemForModel : undefined,
                      finalize: (a) => {
                        remainingMainSteps--;
                        return forcedFinalize({
                          model: runtime.model,
                          messages: a.messages,
                          system: a.system,
                          providerOptions: providerOpts,
                        });
                      },
                    });
                  } catch {
                    _rescued = null;
                  }
                  try {
                    if (deps.session) {
                      logInteraction(deps.session.id, "stall_rescue", {
                        data: {
                          outcome: _rescued ? "rescued" : "no_text",
                          toolResultCount: turnToolResults.length,
                          chars: _rescued?.length ?? 0,
                        },
                      });
                    }
                  } catch (err) {
                    // Intentional ignore: telemetry must never break the turn; logged at debug.
                    logTelemetryFailure("stall_rescue", err);
                  }
                }
                if (_rescued) {
                  assistantText += (assistantText ? "\n\n" : "") + _rescued;
                  yield { type: "content", content: _rescued };
                }
                // Persist a record of the interrupted turn BEFORE returning so
                // the next turn is not amnesiac. Previously this returned with
                // nothing persisted → the next turn saw "no previous turn" and
                // redid the work, orphaning any edits the stalled turn applied
                // (live obs 2026-06-04, deepseek-v4-flash). When rescued, the
                // note now carries the synthesized answer too (assistantText).
                // Best-effort: never let persistence failure block surfacing.
                if (!streamOk) {
                  try {
                    const _stallNote = buildInterruptedTurnNote(
                      assistantText,
                      activeToolCalls.map((c) => c.function.name),
                    );
                    deps.appendCompletedTurn(userModelMessage, [
                      { role: "assistant", content: _stallNote } as ModelMessage,
                    ]);
                    streamOk = true;
                  } catch {
                    /* best-effort — surface the stall regardless */
                  }
                }
                if (_rescued) {
                  // Recovered a best-effort answer from partial data — surface
                  // a soft notice instead of the scary "not responding" error.
                  yield {
                    type: "content",
                    content:
                      "\n\n[Note: the model connection stalled; the answer above is a best-effort synthesis " +
                      "from the tool results gathered before the stall and may be incomplete.]",
                  };
                  yield { type: "done" };
                  return;
                }
                notifyObserver(observer?.onError, { message: stallErrorMessage, timestamp: Date.now() });
                yield { type: "error", content: stallErrorMessage, isAuthError: false };
                yield { type: "done" };
                return;
              }
              yield { type: "content", content: "\n\n[Cancelled]" };
              break;
          }
        }
        stall.dispose(); // stream drained normally — stop the stall watchdog

        // ─── convene_council consumption ───────────────────────────────
        // The convene_council tool queued a request during THIS step's execute().
        // Consume it here in the OUTER loop after every stream drain — NOT solely
        // via dynamicStopWhen, because a phase-1 SAMR step ends on stepCountIs(1)
        // and never evaluates the stop hook (design-debate BUG 2). Runs the
        // council autonomously (suppressPreDebateCards + suppressPostDebate: no
        // blocking card before the debate, no decision surface after it — no
        // card, no continuation), splices the synthesis into the
        // convene tool_result, grafts into deps.messages, and restarts the step
        // so the model reads the conclusion as the tool result and continues.
        if (hasPendingCouncilConvene()) {
          if (responseToolCalled) {
            // The same step also emitted a terminal respond_* answer — the model
            // is done; discard the convene request rather than override the
            // answer (design-debate BUG 1: never let the flag leak across turns).
            consumeCouncilConvene();
            logger.warn("orchestrator", "convene: discarded — step also emitted a terminal response tool");
          } else {
            const pendingId = peekCouncilConveneToolCallId();
            let conveneResponse: Awaited<typeof result.response> | null = null;
            try {
              conveneResponse = await result.response;
            } catch (err) {
              logger.error("orchestrator", "convene: failed to read response.messages", {
                error: (err as Error)?.message,
              });
            }
            // BUG 3 guard: only run council when the pending convene toolCallId is
            // a recorded tool-result in THIS drain's messages — else a nested
            // frame's convene call would be wrongly consumed by this loop.
            const belongsHere =
              !!conveneResponse &&
              !!pendingId &&
              conveneResponse.messages.some(
                (m: { role?: string; content?: unknown }) =>
                  m?.role === "tool" &&
                  Array.isArray(m.content) &&
                  (m.content as Array<{ type?: string; toolCallId?: string }>).some(
                    (p) => p?.type === "tool-result" && p?.toolCallId === pendingId,
                  ),
              );
            if (belongsHere && conveneResponse) {
              const req = consumeCouncilConvene();
              // Loop guard: a second convene in the SAME turn short-circuits —
              // do NOT pay for another council. Splice a non-binding suggestion
              // pointing the model at the synthesis already in the transcript so
              // it responds (or asks the user) instead of re-convening forever.
              if (conveneRunsThisTurn >= COUNCIL_MAX_CONVENES_PER_TURN) {
                logger.warn("orchestrator", "convene: loop guard hit — suppressing re-convene", {
                  conveneRunsThisTurn,
                  cap: COUNCIL_MAX_CONVENES_PER_TURN,
                });
                const suggestion =
                  "[The council already convened this turn — its synthesis is in the transcript above. " +
                  "Do NOT convene again for the same question. Use that synthesis now: give the user your " +
                  "recommendation, or call ask_user if you need their go-ahead before implementing.]";
                const { messages: guardSpliced, replaced: guardReplaced } = spliceConveneToolResult(
                  conveneResponse.messages as Array<{ role: string; content?: unknown }>,
                  req?.toolCallId ?? null,
                  suggestion,
                );
                if (!guardReplaced) {
                  logger.warn("orchestrator", "convene: loop-guard splice found no matching toolCallId", {
                    toolCallId: req?.toolCallId ?? null,
                  });
                }
                const guardNewMsgs = guardSpliced.slice(deps.messages.length);
                for (const msg of guardNewMsgs) deps.conversation.append(msg as ModelMessage, null);
                continue; // re-enter with the suggestion as the tool result
              }
              conveneRunsThisTurn++;
              yield { type: "content", content: "\n[Convening the council…]\n" };
              // Filter the terminal `done` runCouncilV2 emits on its
              // non-continuation path (orchestrator.ts ~2274): letting it through
              // would finalize the UI turn BEFORE we restart streamText below, so
              // the model's post-council continuation would be orphaned/invisible
              // (live-caught: council ran, synthesis produced, but no final answer
              // rendered). We continue the SAME turn ourselves via the splice +
              // `continue` restart, so the council's `done` must not propagate.
              const { synthesis, spliceValue } = yield* runConveneCouncil(deps, userMessage, {
                observer,
                userModelMessage,
                // Gate A — thread the main turn's already-classified scope so
                // runCouncil skips a redundant self-classify round-trip.
                externalTopic: pilCtx.scopeKind === "external",
                reason: req?.reason ?? undefined,
              });
              if (!synthesis || synthesis.trim().length === 0) {
                logger.warn("orchestrator", "convene: council returned no synthesis", { reason: req?.reason ?? null });
              }
              const { messages: spliced, replaced } = spliceConveneToolResult(
                conveneResponse.messages as Array<{ role: string; content?: unknown }>,
                req?.toolCallId ?? null,
                spliceValue,
              );
              if (!replaced) {
                logger.warn("orchestrator", "convene: tool_result splice found no matching toolCallId", {
                  toolCallId: req?.toolCallId ?? null,
                });
              }
              // Graft the new messages (assistant tool-call + spliced tool-result)
              // into deps.messages, then restart the step so the model reads the
              // synthesis as the convene tool's result (SAMR restart precedent).
              const newMsgs = spliced.slice(deps.messages.length);
              for (const msg of newMsgs) deps.conversation.append(msg as ModelMessage, null);
              continue; // re-enter the loop with the spliced history
            }
          }
        }

        // ─── SAMR Phase 1 → Phase 2 transition ─────────────────────────
        // Phase 1 (premium model) produced tool calls but the SDK stopped
        // before executing them (stopWhen: stepCountIs(1)). Append the
        // assistant message to deps.messages and restart the loop with
        // the fast execution model. Phase 2's streamText call will see
        // the pending tool calls and execute them automatically.
        //
        // EXCEPT when Phase 1 emitted a response tool: a `respond_*` call IS
        // the terminal structured answer (identity execute), not work to hand
        // to Phase 2. Transitioning here would (a) skip the structured_response
        // yield below — the answer never reaches the TUI — and (b) append a
        // dangling assistant tool-call WITHOUT its tool-result (only assistant
        // msgs are pushed), corrupting Phase 2's history. Fall through instead
        // so the buffered answer is yielded + persisted on this turn.
        if (stepRouterPhase === "phase1" && phase1HadToolCalls && !responseToolCalled && remainingMainSteps > 0) {
          try {
            const phase1Response = await result.response;
            // Append only new messages (assistant message with tool calls)
            const newMsgs = phase1Response.messages.slice(deps.messages.length);
            for (const msg of newMsgs) {
              if (msg.role === "assistant") {
                deps.conversation.append(msg, null);
              }
            }
          } catch {
            // If response extraction fails, fall through to normal completion
          }
          stepRouterPhase = "phase2";
          continue; // Re-enter while loop with Phase 2 (fast) model
        }

        // Surface the single most-complete response-tool answer buffered
        // during the stream (see _pendingStructuredResponse). Yielding here —
        // once, after the stream drained and after the Phase 1 transition —
        // collapses any duplicate response-tool emissions in the turn into a
        // single structured_response block for the UI.
        if (_pendingStructuredResponse) {
          // Schema-mismatch normalization: when the model calls a typed
          // respond_<task> (e.g. respond_analyze) but sends a payload shaped
          // like respond_general ({ response: "..." } without schema-specific
          // fields like `findings`), the TUI typed renderer renders an empty
          // box. Normalize taskType to 'general' so the plain-markdown
          // renderer is used. See normalizeStructuredResponseTaskType() docs.
          // Session 48d22fe436f6: respond_analyze({ response: "..." }) →
          // analyze renderer showed empty findings list → answer swallowed.
          const _normalizedType = normalizeStructuredResponseTaskType(
            _pendingStructuredResponse.taskType,
            _pendingStructuredResponse.data,
          );
          if (_normalizedType !== _pendingStructuredResponse.taskType) {
            _pendingStructuredResponse = { taskType: _normalizedType, data: _pendingStructuredResponse.data };
          }
          yield {
            type: "structured_response" as StreamChunk["type"],
            structuredResponse: _pendingStructuredResponse,
          };
          // Ensure DB has the answer as assistant row even if later _finalMessages
          // or buildChatEntries path drops the tool-call-only assistant (sanitize,
          // response-tool terminal, vision bridge, sub-delegate). Prevents TUI
          // "flashed then vanished" on finalizeActiveTurn + getChatEntries().
          if (deps.session) {
            try {
              const _d = _pendingStructuredResponse.data as { response?: unknown };
              const _ans =
                typeof _d.response === "string" ? _d.response : JSON.stringify(_pendingStructuredResponse.data);
              deps.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: _ans } as ModelMessage]);
            } catch (err) {
              // Best-effort persistence of the structured-response assistant row — a
              // failure here must not lose the answer the user already saw, but it
              // MUST be surfaced (No-Silent-Catch) so a broken DB/session write does
              // not rot silently. TUI "flashed then vanished" debug trail lives here.
              console.warn(
                `[tool-engine] appendCompletedTurn(structured-response) failed: ${(err as Error)?.message ?? err}`,
              );
            }
          }
          if (_responseToolEmitCount > 1 && deps.session) {
            try {
              logInteraction(deps.session.id, "f6_synthesis", {
                eventSubtype: "response_tool_deduped",
                data: { emitted: _responseToolEmitCount, keptChars: _pendingStructuredResponseLen },
              });
            } catch (err) {
              // Intentional ignore: telemetry must never break the turn; logged at debug.
              logTelemetryFailure("f6_synthesis", err);
            }
          }
        }

        if (signal.aborted) {
          if (_pendingStructuredResponse) {
            try {
              const _d = _pendingStructuredResponse.data as { response?: unknown };
              const _ans =
                typeof _d.response === "string" ? _d.response : JSON.stringify(_pendingStructuredResponse.data);
              deps.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: _ans } as ModelMessage]);
            } catch (err) {
              // Same best-effort persist on abort — surface the failure rather than
              // swallow it (No-Silent-Catch), mirroring the non-abort path above.
              console.warn(
                `[tool-engine] appendCompletedTurn(structured-response, aborted) failed: ${(err as Error)?.message ?? err}`,
              );
            }
          }
          deps.discardAbortedTurn(userModelMessage);
          yield { type: "done" };
          return;
        }

        try {
          const response = await result.response;
          if (!signal.aborted) {
            // Scrub oversized base64 image payloads from tool-result parts
            // BEFORE persisting. The vision bridge above only modified the
            // transient `tr` shown to the user — `response.messages` from
            // the AI SDK still carries the full base64 (e.g. Playwright
            // screenshot, ~1.5MB). Persisting that lets it accumulate and
            // overflow the model's context on subsequent turns.
            const scrubbed = rewriteSafetyApprovedToolResults(scrubImagePayloadsInMessages(response.messages));

            // Phase 5 F6 — synthesis step when stream ended without a final
            // text response. Cheap models (DeepSeek V4 Flash) frequently
            // emit only tool-calls in their last step and stop, leaving the
            // user staring at "Here's the summary:..." truncation that
            // required a manual "tiếp tục" turn-2 to coax out. Detect that
            // shape and inject ONE forcedFinalize call (same path as 4B
            // ceiling-hit) so the answer arrives on turn 1.
            //
            // Skip when 4B ceiling already triggered its own forcedFinalize
            // below — running both would double-bill and duplicate text.
            let _f6SynthesisText: string | null = null;
            // Assigned inside the dynamicStopWhen closure, which TS flow analysis does not see.
            const _dispatchedEndTurn = _dispatchEndTurn as { jobs: StartedJob[]; text: string } | null;
            const _f6LastMsg = scrubbed.at(-1);
            const _f6LastRole = _f6LastMsg?.role ?? "none";
            let _f6Outcome:
              | "skip_ceiling"
              | "skip_has_text"
              | "skip_response_tool"
              | "skip_explicit_limit"
              | "pending_review"
              | "dispatch_end_turn"
              | "fired_empty"
              | "fired_text"
              | "error" = "skip_ceiling";
            let _f6Elapsed = 0;
            let _f6ChunkChars = 0;
            let _f6Error: string | null = null;
            let _f6MarkupFailure = false;
            // A response tool already produced the final structured answer —
            // F6 synthesis would duplicate it as prose. Skip entirely. With
            // the stopWhen terminal-halt above, the turn now ends right after
            // the response tool (last scrubbed message is the response
            // tool-result, role "tool"), which would otherwise trip the
            // _needsSynthesis "ended on a tool" branch and double-respond.
            if (responseToolCalled) {
              _f6Outcome = "skip_response_tool";
            } else if (!_ceilingHit) {
              const _needsSynthesis = (() => {
                if (!_f6LastMsg) return false;
                if (_f6LastMsg.role === "tool") return true;
                if (_f6LastMsg.role !== "assistant") return false;
                const _c = _f6LastMsg.content;
                if (typeof _c === "string") return !_c.trim();
                if (!Array.isArray(_c)) return false;
                return !(_c as Array<Record<string, unknown>>).some(
                  (p) => p && p.type === "text" && typeof p.text === "string" && (p.text as string).trim().length > 0,
                );
              })();
              if (!_needsSynthesis) {
                _f6Outcome = "skip_has_text";
              } else if (_dispatchedEndTurn && _f6LastMsg?.role === "tool") {
                // S1b (R30) — the model ended its turn with endTurn:true on a
                // dispatch-only step. Its own same-step text (already streamed
                // and in `scrubbed`) is the answer; only when it wrote none does
                // the host add a status line from the launch receipts.
                _f6Outcome = "dispatch_end_turn";
                if (!_dispatchedEndTurn.text.trim()) {
                  const status = buildDispatchStatusLine(
                    _dispatchedEndTurn.jobs,
                    detectReplyLanguageHint(userMessage) === "Vietnamese",
                  );
                  _f6SynthesisText = status;
                  const content = assistantText.length ? `\n\n${status}` : status;
                  assistantText += content;
                  yield { type: "content", content };
                }
              } else if (await hasPendingPlanReview(_f6LastMsg)) {
                // FLOW intentionally paused for a background job. The receipt is
                // enough to close this turn without a provider call or a verdict.
                const pending =
                  detectReplyLanguageHint(userMessage) === "Vietnamese"
                    ? "Đã gửi plan đi review ở nền. FLOW đang chờ kết quả review."
                    : "Plan review is running in the background. FLOW is waiting for the review result.";
                _f6SynthesisText = pending;
                _f6Outcome = "pending_review";
                const content = assistantText.length ? `\n\n${pending}` : pending;
                assistantText += content;
                yield { type: "content", content };
              } else if (remainingMainSteps === 0) {
                _f6Outcome = "skip_explicit_limit";
                _f6SynthesisText = explicitLimitNotice;
                assistantText += explicitLimitNotice;
                yield { type: "content", content: explicitLimitNotice };
              } else {
                const _f6Start = Date.now();
                try {
                  remainingMainSteps--;
                  const _ff = await forcedFinalize({
                    model: runtime.model,
                    messages: [..._topMessagesForCall, ...scrubbed] as unknown[],
                    system: typeof systemForModel === "string" ? systemForModel : undefined,
                    providerOptions: providerOpts,
                  });
                  _f6Elapsed = Date.now() - _f6Start;
                  _f6ChunkChars = (_ff.text ?? "").length;
                  if (_ff.text.trim()) {
                    _f6SynthesisText = _ff.text;
                    assistantText += _ff.text;
                    yield { type: "content", content: _ff.text };
                    _f6Outcome = "fired_text";
                  } else {
                    _f6Outcome = "fired_empty";
                  }
                } catch (_err) {
                  _f6Elapsed = Date.now() - _f6Start;
                  _f6Outcome = "error";
                  _f6Error = (_err as Error)?.message?.slice(0, 200) ?? String(_err).slice(0, 200);
                  _f6MarkupFailure = _err instanceof ToolCallMarkupLeakError;
                  if (_err instanceof ToolCallMarkupLeakError) {
                    suppressedMarkupIntent = describeLeakedToolCalls(_err.suppressed);
                  }
                  logger.file("warn", "orchestrator", "Final synthesis failed", {
                    error: _f6Error,
                    sessionId: deps.session?.id,
                  });
                }
              }
            }
            if ((_f6Outcome === "error" || _f6Outcome === "fired_empty") && !signal.aborted) {
              retryEmptyFinal =
                remainingMainSteps > 0 &&
                _f6MarkupFailure &&
                !_toolsAreEmpty &&
                emptyFinalRecoveries < 1 &&
                textToolReSteerCount < MAX_TEXT_TOOL_RESTEER &&
                !_hardCapHit &&
                !_noProgressHit &&
                !_ceilingHit &&
                _lastFinishReason !== "length" &&
                stepNumber + 1 < _stepLimits.softCap &&
                stepNumber + 1 < _stepLimits.hardCap;
              // Output-token truncation has its own bounded continuation below.
              if (!retryEmptyFinal && _lastFinishReason !== "length") {
                finalAnswerFailed = true;
                const notice =
                  "\n\n[Task incomplete: the model did not produce a usable final answer. Completed tool results have been retained. Retry the request or switch model.]";
                _f6SynthesisText = notice;
                assistantText += notice;
                yield { type: "content", content: notice };
                if (deps.session)
                  logInteraction(deps.session.id, "final_answer_failure", {
                    model: turnModelId,
                    data: {
                      outcome: _f6Outcome,
                      markupFailure: _f6MarkupFailure,
                      recoveries: emptyFinalRecoveries,
                      completedToolCalls: activeToolCalls.length,
                    },
                  });
              }
            }
            try {
              if (deps.session) {
                logInteraction(deps.session.id, "f6_synthesis", {
                  data: {
                    outcome: _f6Outcome,
                    lastMsgRole: _f6LastRole,
                    elapsedMs: _f6Elapsed,
                    chars: _f6ChunkChars,
                    error: _f6Error,
                    ceilingHit: _ceilingHit,
                    scrubbedLen: scrubbed.length,
                    recoveryScheduled: retryEmptyFinal,
                    ...(_f6Outcome === "dispatch_end_turn" && _dispatchedEndTurn
                      ? {
                          dispatchedJobs: _dispatchedEndTurn.jobs.map((job) => job.id),
                          hostStatusLine: !_dispatchedEndTurn.text.trim(),
                        }
                      : {}),
                  },
                });
              }
            } catch (err) {
              // Intentional ignore: telemetry must never break the turn; logged at debug.
              logTelemetryFailure("f6_synthesis", err);
            }

            // Output limit: the final step stopped on finishReason "length"
            // (the provider ran out of maxOutputTokens, usually mid-sentence).
            // Decide now — before the grounding footnote, which must not land
            // between the cut text and its continuation. An answer that came
            // from a response tool or the F6 synthesis is already complete.
            _outputLimitAction = decideOutputLimitAction({
              finishReason: _lastFinishReason,
              answeredElsewhere: responseToolCalled || _f6SynthesisText !== null,
              continuations: outputLimitContinuations,
              cap: remainingMainSteps > 0 ? outputLimitContinuationCap : 0,
            });

            // Summary-phase grounding check (Agent Operating Contract, runtime
            // half). Soft-flag counts / file:line refs in the final synthesis
            // that don't appear in this turn's tool outputs — possible
            // hallucination. Never blocks: emits a grounding-flag event + a
            // warn toast + an inline advisory footnote. Only runs when the
            // turn actually produced tool output (a corpus to ground against)
            // and is not chitchat. See grounding-check.ts.
            if (
              process.env.MUONROI_DISABLE_GROUNDING_CHECK !== "1" &&
              !isChitchat &&
              _outputLimitAction !== "continue" &&
              assistantText.trim().length > 0
            ) {
              try {
                const _gParts: string[] = [];
                let _gHadTool = false;
                for (const _gm of scrubbed as Array<{ role?: string; content?: unknown }>) {
                  if (!_gm || _gm.role === "assistant") continue;
                  if (_gm.role === "tool") _gHadTool = true;
                  const _gc = _gm.content;
                  _gParts.push(typeof _gc === "string" ? _gc : JSON.stringify(_gc));
                }
                if (_gHadTool) {
                  const _claims = findUnverifiedClaims(assistantText, _gParts.join("\n"));
                  if (_claims.length > 0) {
                    const _footnote = buildGroundingFootnote(_claims);
                    assistantText += _footnote;
                    yield { type: "content", content: _footnote };
                    const _gar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                      | { emitEvent: (e: unknown) => void }
                      | undefined;
                    const _claimTexts = _claims.map((c) => c.text);
                    _gar?.emitEvent({
                      t: "event",
                      kind: "grounding-flag",
                      claims: _claimTexts,
                      count: _claims.length,
                      ts: Date.now(),
                    });
                    _gar?.emitEvent({
                      t: "event",
                      kind: "toast",
                      level: "warn",
                      text: `grounding: ${_claims.length} unverified claim(s) — ${_claimTexts.join(", ")}`,
                    });
                    if (deps.session) {
                      try {
                        logInteraction(deps.session.id, "grounding_flag", {
                          data: { claims: _claimTexts, count: _claims.length },
                        });
                      } catch (err) {
                        // Intentional ignore: telemetry must never break the turn; logged at debug.
                        logTelemetryFailure("grounding_flag", err);
                      }
                    }
                  }
                }
              } catch {
                /* grounding check is best-effort — never break finalize */
              }
            }

            // Host checks on the final answer (never rewrite it; footers are
            // appended, shown, persisted and logged):
            //  - test/build claims vs the session's RECORDED runs (bash,
            //    verification_run, run_gate, worker [host-verification] records);
            //  - orchestrator "the task is done" vs the pinned root goal's
            //    open_items, the latest todo list and FLOW implementation
            //    verification — without requiring a context_load call.
            const _hostFooters: string[] = [];
            if (
              process.env.MUONROI_DISABLE_GROUNDING_CHECK !== "1" &&
              !isChitchat &&
              _outputLimitAction !== "continue" &&
              assistantText.trim().length > 0
            ) {
              try {
                const _history = [...(deps.messages as unknown[]), ...(scrubbed as unknown[])];
                const _recorded = recordVerifications(deps.session?.id ?? "_anon", outcomesFromMessages(_history));
                const _vClaims = checkVerificationClaims(assistantText, _recorded);
                // The repository is read only when the answer actually claims completion.
                const _deliverables =
                  deps.executionRole === "orchestrator" && findCompletionClaim(assistantText)
                    ? await taskContext.deliverableRefusals?.()
                    : undefined;
                const _completion =
                  deps.executionRole === "orchestrator"
                    ? checkCompletionClaim(
                        assistantText,
                        taskContext.working.snapshot(),
                        taskContext.completionFacts?.() ?? null,
                        latestOpenTodos(_history),
                        _deliverables ?? [],
                      )
                    : null;
                const _har = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                  | { emitEvent: (e: unknown) => void }
                  | undefined;
                if (_vClaims.length > 0) {
                  const _footer = buildVerificationFootnote(_vClaims);
                  _hostFooters.push(_footer);
                  assistantText += _footer;
                  yield { type: "content", content: _footer };
                  const _texts = _vClaims.map((c) => `"${c.text}" (${c.reason})`);
                  _har?.emitEvent({
                    t: "event",
                    kind: "grounding-flag",
                    claims: _texts,
                    count: _texts.length,
                    ts: Date.now(),
                  });
                  _har?.emitEvent({
                    t: "event",
                    kind: "toast",
                    level: "warn",
                    text: `grounding: ${_texts.length} test/build claim(s) without a recorded run — ${_texts.join("; ")}`,
                  });
                  if (deps.session)
                    logInteraction(deps.session.id, "verification_claim_flag", {
                      data: { claims: _vClaims, recordedRuns: _recorded.length },
                    });
                }
                if (_completion) {
                  const _footer = buildCompletionFooter(_completion);
                  _hostFooters.push(_footer);
                  assistantText += _footer;
                  yield { type: "content", content: _footer };
                  _har?.emitEvent({
                    t: "event",
                    kind: "toast",
                    level: "warn",
                    text: `completion: answer says done but ${_completion.openItems.length + _completion.openTodos.length + _completion.deliverables.length} item(s) remain open${_completion.implementationVerification ? ` and FLOW verification is ${_completion.implementationVerification}` : ""}`,
                  });
                  if (deps.session)
                    logInteraction(deps.session.id, "completion_check", {
                      data: {
                        status: "incomplete",
                        claim: _completion.claim,
                        rootGoal: _completion.rootGoal,
                        openItems: _completion.openItems,
                        openTodos: _completion.openTodos,
                        implementationVerification: _completion.implementationVerification,
                      },
                    });
                }
              } catch (err) {
                logger.warn("orchestrator", "Final-answer host checks failed; answer delivered unchecked", {
                  error: err instanceof Error ? err.message : String(err),
                  stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
                });
              }
            }

            const _finalMessages = sanitizeModelMessages(scrubbed) as ModelMessage[];
            if (_f6SynthesisText !== null) {
              _finalMessages.push({
                role: "assistant",
                content: _f6SynthesisText,
              } as ModelMessage);
            }
            for (const _footer of _hostFooters) appendNoticeToFinalMessages(_finalMessages, _footer);
            // Out of continuations (or disabled): never let a cut reply pass
            // as finished. The notice goes into the persisted messages too —
            // the TUI re-renders the transcript from them when the turn ends.
            if (_outputLimitAction === "notice") {
              const _notice = buildOutputLimitNotice({
                maxOutputTokens: turnMaxOutputTokensParam.maxOutputTokens,
                continuations: outputLimitContinuations,
              });
              assistantText += _notice;
              yield { type: "content", content: _notice };
              appendNoticeToFinalMessages(_finalMessages, _notice);
              try {
                if (deps.session) {
                  logInteraction(deps.session.id, "output_limit", {
                    model: turnModelId,
                    data: {
                      action: "notice",
                      continuations: outputLimitContinuations,
                      maxOutputTokens: turnMaxOutputTokensParam.maxOutputTokens ?? null,
                    },
                  });
                }
              } catch (err) {
                // Intentional ignore: telemetry must never break the turn; logged at debug.
                logTelemetryFailure("output_limit", err);
              }
            }
            deps.appendCompletedTurn(userModelMessage, _finalMessages);
            streamOk = true;
          }
        } catch (responseError: unknown) {
          // H4: recover from an input-overflow error via compact-and-retry-once.
          // The `!assistantText.trim()` guard applies only to provider
          // context-limit errors (which fire before any text streams). The gate's
          // typed InputCeilingExceededError trips at a LATE step, AFTER text has
          // already streamed, so it must recover regardless of assistantText.
          const isCeilingError = responseError instanceof InputCeilingExceededError;
          if (
            !attemptedOverflowRecovery &&
            modelInfo &&
            isContextLimitError(responseError) &&
            (isCeilingError || !assistantText.trim())
          ) {
            attemptedOverflowRecovery = true;
            continue;
          }
        }

        if (signal.aborted) {
          deps.discardAbortedTurn(userModelMessage);
          yield { type: "done" };
          return;
        }

        if (patternLoopForceHalt) {
          patternLoopForceHalt = false;
          try {
            const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
              | { emitEvent: (e: unknown) => void }
              | undefined;
            _ar?.emitEvent({
              t: "event",
              kind: "toast",
              level: "info",
              text: "vòng lặp tool được phát hiện — đang tự động tiêm prompt nhắc nhở để agent tự sửa đổi",
            });
          } catch {
            /* best-effort */
          }
          stall.dispose();
          await closeMcp?.().catch(() => {});
          continue;
        }

        // Phase 5 Fix 5 — the Phase 4 4B forced-finalize-on-ceiling-hit
        // block lived here. With the matrix ceiling no longer halting the
        // stream (it's pure telemetry now), _ceilingHit can never be true
        // and this branch is dead. F6 synthesis above already covers the
        // "stream ended with no final text" case for both natural model
        // termination AND maxToolRounds halt. Keeping the comment as a
        // breadcrumb for future archaeology.

        if (!streamOk && assistantText.trim()) {
          deps.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: stripDsmlMarkup(assistantText) }]);
        }

        if (retryEmptyFinal && streamOk && !signal.aborted) {
          emptyFinalRecoveries++;
          textToolReSteerCount++;
          emptyFinalSpentSteps += stepNumber + 1;
          deps.conversation.append(
            {
              role: "user",
              content:
                "[Final answer recovery] Your last attempt ended without a usable answer and its text-only synthesis emitted invalid tool markup. " +
                "Continue the original request from the completed tool evidence above. Do not repeat completed actions. " +
                "If further work is required, use the actual tool interface subject to its normal approvals; never write tool-call XML as text. " +
                "Otherwise give the user the verified result and remaining blockers." +
                suppressedMarkupIntent,
            },
            null,
          );
          suppressedMarkupIntent = "";
          if (deps.session)
            logInteraction(deps.session.id, "final_answer_recovery", {
              model: turnModelId,
              data: { attempt: emptyFinalRecoveries, spentSteps: emptyFinalSpentSteps },
            });
          stall.dispose();
          await closeMcp?.();
          continue;
        }

        // Fallback: model responded in text despite tool_choice=required
        // Attempt JSON extraction from assistant text → yield as structured_response
        if (_hasResponseTools && !responseToolCalled && pilCtx.taskType && assistantText.trim()) {
          try {
            const jsonMatch = assistantText.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
              const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
              if (Object.keys(parsed).length > 0) {
                responseToolCalled = true;
                yield {
                  type: "structured_response" as StreamChunk["type"],
                  structuredResponse: {
                    taskType: pilCtx.taskType,
                    data: parsed,
                  },
                };
              }
            }
          } catch {
            // JSON parse failed — leave as text-fallback
          }
        }

        // Track PIL output mode for /optimize metrics
        {
          const { setLastOutputMode } = await import("../pil/store.js");
          if (!_hasResponseTools) setLastOutputMode("conversational");
          else if (responseToolCalled) setLastOutputMode("structured");
          else setLastOutputMode("text-fallback");
        }

        // ROUTE-11: Fire routeFeedback after turn completes (success path).
        // Must come AFTER posttool calls (posttool fires during tool-result processing above).
        // Fire-and-forget — no await. Skipped when taskHash is null (bridge absent).
        {
          const turnDuration = Date.now() - turnStartMs;
          if (taskHash) {
            // The tier actually served. Every decision now carries a taskHash, so this
            // path fires too, and the PIL task tier it used to send overwrote the served
            // tier EE had just recorded (live: balanced → fast on the same hash).
            const tier = routerStore.getState().eeTier ?? taskTypeToTier(pilCtx.taskType);
            void routeFeedback(
              taskHash,
              tier,
              runtime.modelId,
              finalAnswerFailed ? "fail" : "success",
              0, // retryCount: 0 for first attempt
              turnDuration,
            );
          }
          // HTTP path: also report via router store taskHash (covers warm/cold EE routes)
          const storeHash = routerStore.getState().taskHash;
          if (storeHash) {
            reportRouteOutcome(storeHash, finalAnswerFailed ? "fail" : "success", turnDuration);
          }
        }

        // Detect a tool call emitted as plain TEXT (wrong dialect) in the final
        // assistant answer — the action never ran, so the turn would otherwise
        // end silently with broken/half-done work (live: deepseek session
        // 905d564dbde4 emitted `<read_file>` as text after a destructive edit).
        // Detect regardless of how many real tool calls already succeeded: the
        // common failure is the model doing a few real tools, then emitting the
        // NEXT call as text and stopping (live deepseek-native, full-fix CLI: 2
        // real read_file calls, then `<read_file><path>` as text → silent stop).
        // An earlier `activeToolCalls.length === 0` guard suppressed exactly
        // that case. Detector precision (structural invocation shape, not a bare
        // mention) guards against false-firing on a normal final answer.
        const _textToolCall = detectTextEmittedToolCall(assistantText);

        // Interaction log: agent response complete
        try {
          if (deps.session) {
            const sb = statusBarStore.getState();
            const turnDurationMs = Date.now() - turnStartMs;
            // BUG-A telemetry — detect raw DeepSeek native tool-call markup
            // leaking into assistant text. Signature is `<｜｜DSML｜｜` (the
            // fullwidth vertical bars are NOT pipes, they're U+FF5C).
            const _dsmlSig = "｜｜DSML｜｜";
            const _dsmlMatches = assistantText.includes(_dsmlSig);
            const _codeBlockBash = /```\s*bash\b/i.test(assistantText);
            logInteraction(deps.session.id, "agent_response", {
              model: turnModelId,
              inputTokens: sb.in_tokens,
              outputTokens: sb.out_tokens,
              durationMs: turnDurationMs,
              data: {
                textLength: assistantText.length,
                toolCallCount: activeToolCalls.length,
                compacted: deps.getCompactedThisTurn(),
                dsmlLeak: _dsmlMatches,
                bashCodeBlock: _codeBlockBash,
                textToolXmlLeak: _textToolCall.detected,
                textToolXmlTool: _textToolCall.tool,
                incomplete: finalAnswerFailed,
              },
            });
          }
        } catch {
          /* fail-open */
        }

        // `/ideal` only: the turn has no step limit and was ended because it
        // stopped making progress. Say so — a silent stop reads like a crash.
        if (_noProgressHit) {
          yield {
            type: "content",
            content:
              `\n\n[Stopped: the last steps only repeated tool calls that had already run with identical results — ` +
              `no progress. This turn has no step limit; it ends when it stops moving.]\n`,
          };
        }

        // F3b — surface hard-cap stop (absolute ceiling, cannot be bumped).
        if (_hardCapHit) {
          yield {
            type: "content",
            content:
              `\n\n[Hard limit reached: Agent hit the absolute step ceiling of ${deps.hardMaxToolRounds} steps. ` +
              `This turn cannot continue — too many LLM round-trips. ` +
              `Start a new turn or break your task into smaller steps.]\n`,
          };
        }

        // Surface the round-cap stop so the user knows why the agent halted
        // (session 7dcf8fd7d6a4 hit stepCountIs(100) silently, looked like a
        // crash). AI SDK reports finishReason='tool-calls' when the step cap
        // fires with tool calls still pending — distinct from 'stop' (model
        // chose to end). We only warn when stepNumber ≥ cap so a model that
        // legitimately terminates mid-tool-call (rare) doesn't get a false
        // warning. No cap exists inside `/ideal`, so no such warning there.
        if (
          _lastFinishReason === "tool-calls" &&
          deps.explicitStepLimit === undefined &&
          Number.isFinite(_stepLimits.softCap) &&
          stepNumber >= deps.maxToolRounds - 1
        ) {
          yield {
            type: "content",
            content:
              `\n\n[Stopped: Agent paused execution to prevent runaway loops (hit step cap of ${deps.maxToolRounds}). ` +
              `If you want to continue the current task, simply reply with "continue" or "tiếp tục". ` +
              `For long tasks, we strongly recommend running the \`/compact\` command first to free up context memory before continuing.]\n`,
          };
        }

        // Output-limit continuation: the reply was cut by maxOutputTokens
        // (finishReason "length") and is already persisted above. Ask the model
        // to resume from the exact cut point and re-run the attempt, so the
        // remaining text streams straight after the cut one. Same re-entry shape
        // as the text-tool re-steer below (in-memory user message + `continue`);
        // bounded per turn by outputLimitContinuationCap, after which the
        // finalize path appends a visible cut-off notice instead.
        if (_outputLimitAction === "continue" && streamOk && !signal.aborted) {
          outputLimitContinuations++;
          deps.conversation.append({ role: "user", content: buildOutputLimitContinuationPrompt(assistantText) }, null);
          if (deps.session) {
            try {
              logInteraction(deps.session.id, "output_limit", {
                model: turnModelId,
                data: {
                  action: "continue",
                  attempt: outputLimitContinuations,
                  cap: outputLimitContinuationCap,
                  maxOutputTokens: turnMaxOutputTokensParam.maxOutputTokens ?? null,
                },
              });
            } catch (err) {
              // Intentional ignore: telemetry must never break the turn; logged at debug.
              logTelemetryFailure("output_limit", err);
            }
          }
          try {
            const _oar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
              | { emitEvent: (e: unknown) => void }
              | undefined;
            _oar?.emitEvent({
              t: "event",
              kind: "toast",
              level: "info",
              text: `reply hit the output-token limit — continuing (${outputLimitContinuations}/${outputLimitContinuationCap})`,
            });
          } catch {
            /* best-effort */
          }
          await closeMcp?.().catch(() => {});
          continue;
        }

        // Tool-call-as-text leak: the model wrote a tool invocation as plain
        // text (wrong dialect) and made NO real tool call, so the action never
        // ran. Auto-recover ONCE: append a corrective message and re-run the
        // turn so the model can invoke the tool properly. The just-finished
        // (text-only) turn is already persisted above — the model sees its own
        // mistake plus the correction. Mirrors the proven phase-switch re-entry
        // (it also pushes to deps.messages then `continue`s); bounded by
        // MAX_TEXT_TOOL_RESTEER so a persistently-degrading model can't loop.
        if (_textToolCall.detected && streamOk && textToolReSteerCount < MAX_TEXT_TOOL_RESTEER) {
          textToolReSteerCount++;
          // Recover the model's INTENT from the leaked markup (DeepSeek-native
          // DSML carries the tool + args) so the corrective restates the exact
          // call — far more effective than a generic "use the tool" nudge.
          // Host-built, not persisted: seq null keeps the next reply's seq on the next reply.
          deps.conversation.append(
            {
              role: "user",
              content: buildTextToolResteerMessage(_textToolCall.tool, assistantText),
            },
            null,
          );
          if (deps.session) {
            try {
              logInteraction(deps.session.id, "text_tool_resteer", {
                model: turnModelId,
                data: { tool: _textToolCall.tool, attempt: textToolReSteerCount },
              });
            } catch (err) {
              // Intentional ignore: telemetry must never break the turn; logged at debug.
              logTelemetryFailure("text_tool_resteer", err);
            }
          }
          {
            const _gar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
              | { emitEvent: (e: unknown) => void }
              | undefined;
            _gar?.emitEvent({
              t: "event",
              kind: "toast",
              level: "info",
              text: `model wrote a ${_textToolCall.tool} tool call as text — re-steering to use the tool interface`,
            });
          }
          await closeMcp?.().catch(() => {});
          continue;
        }

        // Re-steer exhausted: inject DSML intent as a user message so the
        // model re-issues the same calls via the real tool interface.
        if (_textToolCall.detected) {
          const _parsedDsml = assistantText ? parseLeakedToolCalls(assistantText) : [];
          if (_parsedDsml.length > 0 && textToolReSteerCount < MAX_TEXT_TOOL_RESTEER) {
            textToolReSteerCount++;
            const _intentStr = _parsedDsml
              .map(
                (c) =>
                  `${c.name}(${Object.entries(c.args)
                    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
                    .join(", ")})`,
              )
              .join("; ");
            deps.conversation.append(
              {
                role: "user",
                content: `[DSML intent: ${_intentStr} — re-issue via the tool interface now.]`,
              },
              null,
            );
            await closeMcp?.().catch(() => {});
            continue;
          }
          // No parseable leaked call — surface the dead-end warning.
          yield {
            type: "content",
            content:
              `\n\n[⚠ The model wrote a \`${_textToolCall.tool}\` tool call as TEXT instead of invoking the tool, ` +
              "so that action did NOT run and this turn made no real progress. " +
              "Re-run the request (optionally with a more capable model) — the tool interface was not used.]\n",
          };
          const _gar2 = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
            | { emitEvent: (e: unknown) => void }
            | undefined;
          _gar2?.emitEvent({
            t: "event",
            kind: "toast",
            level: "warn",
            text: `model emitted a ${_textToolCall.tool} tool call as text — action not executed`,
          });
        }

        const stopInput: StopHookInput = {
          hook_event_name: "Stop",
          session_id: deps.session?.id,
          cwd: deps.bash.getCwd(),
        };
        await deps.fireHook(stopInput, signal).catch(hookFailed("Stop", deps.session?.id));

        // Debug trace: emit pipeline summary
        if (_debugOn) {
          const sb = statusBarStore.getState();
          const defaultInfo = getModelInfo(deps.modelId);
          const usedInfo = getModelInfo(turnModelId);
          const routerSaved =
            defaultInfo && usedInfo && defaultInfo.outputPrice > usedInfo.outputPrice
              ? (sb.out_tokens * (defaultInfo.outputPrice - usedInfo.outputPrice)) / 1_000_000
              : 0;
          const cacheSaved =
            sb.cache_read_tokens > 0 && defaultInfo
              ? (sb.cache_read_tokens *
                  (defaultInfo.inputPrice - (defaultInfo.cachedInputPrice ?? defaultInfo.inputPrice * 0.1))) /
                1_000_000
              : 0;
          const trace: TurnTrace = {
            turn_id: _debugTurnId,
            timestamp: turnStartMs,
            raw_prompt: userMessage,
            steps: _debugSteps,
            model_requested: deps.modelId,
            model_used: turnModelId,
            routed: turnModelId !== deps.modelId,
            input_tokens: sb.in_tokens,
            output_tokens: sb.out_tokens,
            cache_read_tokens: sb.cache_read_tokens,
            cost_usd: sb.session_usd,
            estimated_savings: {
              pil_tokens_saved: _pilEnrichmentDeltaSnapshot > 0 ? _pilEnrichmentDeltaSnapshot : 0,
              cache_tokens_saved: sb.cache_read_tokens,
              router_cost_saved_usd: routerSaved,
              total_tokens_saved:
                (_pilEnrichmentDeltaSnapshot > 0 ? _pilEnrichmentDeltaSnapshot : 0) + sb.cache_read_tokens,
              total_cost_saved_usd: routerSaved + cacheSaved,
            },
          };
          recordTurnTrace(trace);

          const traceLines: string[] = [];
          traceLines.push("\n┌─ Pipeline Trace ─────────────────────────");
          for (const step of _debugSteps) {
            const dur = step.duration_ms < 1 ? "<1ms" : `${step.duration_ms}ms`;
            const saved = step.tokens_saved ? ` (saved ~${step.tokens_saved} tok)` : "";
            traceLines.push(`│ ▸ ${step.name} [${dur}]${saved}`);
            traceLines.push(`│   ${step.output_summary}`);
          }
          const routeLabel = trace.routed ? `${trace.model_requested}→${trace.model_used}` : trace.model_used;
          traceLines.push(
            `│ Model: ${routeLabel} | ↑${sb.in_tokens} ↓${sb.out_tokens} | ${sb.spend_unknown ? "unknown" : `$${sb.session_usd.toFixed(4)}`}`,
          );
          if (trace.estimated_savings.total_cost_saved_usd > 0) {
            traceLines.push(
              `│ Savings: ~${trace.estimated_savings.total_tokens_saved} tok, ~$${trace.estimated_savings.total_cost_saved_usd.toFixed(4)}`,
            );
          }
          traceLines.push("└──────────────────────────────────────────\n");
          yield { type: "content", content: traceLines.join("\n") };
        }

        // Yield done FIRST so the UI releases isProcessing immediately.
        // postTurnCompact is a background optimization that must not block
        // the composer — without this, DeepSeek's 5-30s compaction call
        // keeps the input in loading state and queued messages hang.
        //
        // CRITICAL: postTurnCompact MUST be fire-and-forget (void, NOT await).
        // Even though yield-done happens first, the for-await loop in
        // use-app-logic.tsx does NOT exit until the generator returns.
        // An awaited postTurnCompact blocks the generator's return, which
        // blocks the for-await loop, which blocks finalizeActiveTurn.
        if (modelInfo?.contextWindow) {
          void deps
            .postTurnCompact(provider, system, modelInfo.contextWindow, signal)
            .catch(postTurnCompactFailed(deps.session?.id));
        }
        // Reactive delegation: report this turn's observed tool-output load so
        // the next turn can escalate to an isolated sub-session when it proves
        // heavy — independent of the fragile upfront router. See reactive-delegation.ts.
        deps.reportTurnToolLoad?.(_topLevelCapState?.cumulative ?? 0);
        yield { type: "done" };
        return;
      } catch (err: unknown) {
        if (signal.aborted) {
          deps.discardAbortedTurn(userModelMessage);
          // ROUTE-11: Fire routeFeedback for cancelled turns (abort path).
          // Fire-and-forget — no await. Skipped when taskHash is null.
          {
            const turnDuration = Date.now() - turnStartMs;
            if (taskHash) {
              const tier = routerStore.getState().eeTier ?? taskTypeToTier(pilCtx.taskType);
              void routeFeedback(taskHash, tier, runtime.modelId, "cancelled", 0, turnDuration);
            }
            const storeHash = routerStore.getState().taskHash;
            if (storeHash) {
              reportRouteOutcome(storeHash, "cancelled", turnDuration);
            }
          }
          yield { type: "content", content: "\n\n[Cancelled]" };
          yield { type: "done" };
          return;
        }

        if (!attemptedOverflowRecovery && !assistantText.trim() && modelInfo && isContextLimitError(err)) {
          attemptedOverflowRecovery = true;
          continue;
        }

        // Stall surfaced as a throw (rather than an "abort" stream part):
        // apply the SAME time-to-first-byte re-prompt as the abort-part path.
        // The watchdog already fired (stallTriggered) so its timer is spent —
        // no dispose needed; the next attempt arms a fresh watchdog.
        if (stallTriggered) {
          const _stallBackoff = planStallReprompt();
          if (_stallBackoff != null) {
            await new Promise<void>((r) => setTimeout(r, _stallBackoff));
            if (!signal.aborted) {
              stallTriggered = false;
              continue;
            }
          }
        }

        // Transient network/server error retry — up to MAX_STREAM_RETRIES extra attempts.
        // Only retry when no content has flowed yet (assistantText empty) to avoid
        // partial-output corruption. Honour the abort signal between retries.
        // Skip retry on a stall abort: the provider is unresponsive, so a retry
        // just burns another full stall timeout of silence — surface it instead.
        if (!assistantText.trim() && streamRetryCount < MAX_STREAM_RETRIES && !signal.aborted && !stallTriggered) {
          const { transient } = classifyStreamError(err);
          if (transient) {
            streamRetryCount++;
            // Exponential backoff: 500 → 2000 ms with ±25% jitter
            const baseMs = 500;
            const expMs = Math.min(baseMs * 4 ** (streamRetryCount - 1), 8_000);
            const spread = expMs * 0.25;
            const nextDelayMs = Math.round(expMs + (Math.random() * 2 - 1) * spread);
            const errorName = err instanceof Error ? err.name : "Error";
            const errorMessage = err instanceof Error ? err.message : String(err);
            // Emit harness telemetry event
            try {
              const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                | { emitEvent: (e: unknown) => void }
                | undefined;
              _ar?.emitEvent({
                t: "event",
                kind: "stream-retry",
                attempt: streamRetryCount,
                maxAttempts: MAX_STREAM_RETRIES + 1,
                errorName,
                errorMessage,
                nextDelayMs,
              });
            } catch {
              /* best-effort */
            }
            try {
              if (deps.session) {
                logInteraction(deps.session.id, "stream_retry", {
                  data: {
                    attempt: streamRetryCount,
                    maxAttempts: MAX_STREAM_RETRIES + 1,
                    errorName,
                    errorMessage: errorMessage.slice(0, 200),
                    nextDelayMs,
                  },
                });
              }
            } catch {
              /* fail-open */
            }
            await new Promise<void>((resolve) => setTimeout(resolve, nextDelayMs));
            if (!signal.aborted) {
              continue;
            }
          }
        }

        const authError = isAuthenticationError(err);
        // Stall aborts carry an opaque DOMException; show the clear stall
        // message instead of the raw abort reason.
        const friendly = stallTriggered
          ? stallErrorMessage
          : humanizeApiError(err, { modelId: runtime.modelId, providerId: runtime.modelInfo?.provider });
        notifyObserver(observer?.onError, {
          message: friendly,
          timestamp: Date.now(),
        });
        // A turn that ends here never reached (or never finished) a model call,
        // so it leaves no usage/call_accounting row and no assistant message.
        // Record WHY, durably: session c2fda568be6b ended 15 consecutive turns
        // (11:25Z-11:46Z) on "Request context overflow" with nothing in
        // interaction_logs but a `prompt_breakdown` preflight row.
        try {
          if (deps.session) {
            const rawMessage = err instanceof Error ? err.message : String(err);
            logInteraction(deps.session.id, "error", {
              eventSubtype: isContextLimitError(err) ? "context_overflow" : authError ? "auth" : "turn_error",
              model: runtime.modelId,
              data: {
                message: friendly.slice(0, 1000),
                rawMessage: rawMessage.slice(0, 1000),
                attemptedOverflowRecovery,
                stallTriggered,
              },
            });
          }
        } catch (logErr) {
          logger.error("orchestrator", "turn error log failed", {
            error: logErr instanceof Error ? logErr.message : String(logErr),
          });
        }
        yield {
          type: "error",
          content: friendly,
          isAuthError: authError,
        };
        if (_pendingStructuredResponse) {
          const _d = _pendingStructuredResponse.data as { response?: unknown };
          const _ans = typeof _d.response === "string" ? _d.response : JSON.stringify(_pendingStructuredResponse.data);
          deps.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: _ans } as ModelMessage]);
        } else if (assistantText.trim()) {
          deps.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: stripDsmlMarkup(assistantText) }]);
        } else if (deps.session && userWriteAheadSeq != null) {
          markMessageErrored(deps.session.id, userWriteAheadSeq);
        }

        // ROUTE-11: Fire routeFeedback for failed turns (error path).
        // Must come AFTER posttool calls. Fire-and-forget — no await.
        {
          const turnDuration = Date.now() - turnStartMs;
          if (taskHash) {
            const tier = routerStore.getState().eeTier ?? taskTypeToTier(pilCtx.taskType);
            void routeFeedback(taskHash, tier, runtime.modelId, "fail", 0, turnDuration);
          }
          const storeHash = routerStore.getState().taskHash;
          if (storeHash) {
            reportRouteOutcome(storeHash, "fail", turnDuration);
          }
        }

        const stopFailureInput: StopFailureHookInput = {
          hook_event_name: "StopFailure",
          error: friendly,
          session_id: deps.session?.id,
          cwd: deps.bash.getCwd(),
        };
        await deps.fireHook(stopFailureInput, signal).catch(hookFailed("StopFailure", deps.session?.id));

        // Yield done FIRST — same rationale as the success path above.
        // postTurnCompact fire-and-forget so generator returns immediately.
        if (modelInfo?.contextWindow) {
          void deps
            .postTurnCompact(provider, system, modelInfo.contextWindow, signal)
            .catch(postTurnCompactFailed(deps.session?.id));
        }
        // Reactive delegation: report this turn's observed tool-output load so
        // the next turn can escalate to an isolated sub-session when it proves
        // heavy — independent of the fragile upfront router. See reactive-delegation.ts.
        deps.reportTurnToolLoad?.(_topLevelCapState?.cumulative ?? 0);
        yield { type: "done" };
        return;
      } finally {
        disposeProviderWatchdog?.();
        await closeMcp?.().catch(() => {});
      }
    }
  } catch (err) {
    throw err;
  } finally {
    if (deps.isSubSession) {
      deps.emitSubagentStatus(null);
    }
  }
}

export function coalesceReadOnlyMessages(messages: any[]): any[] {
  if (!messages || messages.length === 0) return messages;

  const READ_ONLY_TOOLS = new Set([
    "read_file",
    "grep",
    "bash_output_get",
    "process_list",
    "delegation_read",
    "delegation_ack",
    "delegation_list",
    "ee_query",
    "ee_health",
    "usage_forensics",
    "lsp_query",
    "setup_guide",
    "convene_council",
    "read_pil_context",
    "selfverify_status",
    "selfverify_result",
    "selfverify_list",
    "list_vision_cache",
    "ee_feedback",
    "ee_write",
  ]);

  const result: any[] = [];

  let lastUserIdx = -1;
  for (let k = messages.length - 1; k >= 0; k--) {
    if (messages[k].role === "user") {
      lastUserIdx = k;
      break;
    }
  }

  if (lastUserIdx === -1) return messages;

  for (let k = 0; k <= lastUserIdx; k++) {
    result.push(messages[k]);
  }

  const postUser = messages.slice(lastUserIdx + 1);
  const groups: Array<{ assistant: any; tool: any }> = [];

  let currentAsst: any = null;
  for (const msg of postUser) {
    if (msg.role === "assistant") {
      if (currentAsst) {
        groups.push({ assistant: currentAsst, tool: null });
      }
      currentAsst = msg;
    } else if (msg.role === "tool") {
      if (currentAsst) {
        groups.push({ assistant: currentAsst, tool: msg });
        currentAsst = null;
      } else {
        result.push(msg);
      }
    } else {
      if (currentAsst) {
        groups.push({ assistant: currentAsst, tool: null });
        currentAsst = null;
      }
      result.push(msg);
    }
  }
  if (currentAsst) {
    groups.push({ assistant: currentAsst, tool: null });
  }

  const coalescedGroups: Array<{ assistant: any; tool: any }> = [];

  for (const group of groups) {
    const isReadOnly = (() => {
      if (!group.tool || !group.assistant) return false;
      const toolCalls = getToolCalls(group.assistant);
      if (toolCalls.length === 0) return false;
      return toolCalls.every((tc: any) => {
        const name = tc.toolName || tc.function?.name;
        return name && READ_ONLY_TOOLS.has(name);
      });
    })();

    if (isReadOnly) {
      const prev = coalescedGroups[coalescedGroups.length - 1];
      const prevIsReadOnly =
        prev &&
        (() => {
          if (!prev.tool || !prev.assistant) return false;
          const toolCalls = getToolCalls(prev.assistant);
          if (toolCalls.length === 0) return false;
          return toolCalls.every((tc: any) => {
            const name = tc.toolName || tc.function?.name;
            return name && READ_ONLY_TOOLS.has(name);
          });
        })();

      if (prevIsReadOnly) {
        prev.assistant = mergeAssistantMessages(prev.assistant, group.assistant);
        prev.tool = mergeToolMessages(prev.tool, group.tool);
      } else {
        coalescedGroups.push({ ...group });
      }
    } else {
      coalescedGroups.push(group);
    }
  }

  for (const group of coalescedGroups) {
    if (group.assistant) result.push(group.assistant);
    if (group.tool) result.push(group.tool);
  }

  return result;
}

function getToolCalls(msg: any): any[] {
  if (Array.isArray(msg.toolCalls)) return msg.toolCalls;
  if (Array.isArray(msg.content)) {
    return msg.content.filter((p: any) => p && p.type === "tool-call");
  }
  return [];
}

function mergeAssistantMessages(msg1: any, msg2: any): any {
  const parts1 = Array.isArray(msg1.content)
    ? msg1.content
    : typeof msg1.content === "string" && msg1.content
      ? [{ type: "text", text: msg1.content }]
      : [];
  const parts2 = Array.isArray(msg2.content)
    ? msg2.content
    : typeof msg2.content === "string" && msg2.content
      ? [{ type: "text", text: msg2.content }]
      : [];

  const mergedContent = [...parts1, ...parts2];

  const res: any = {
    role: "assistant",
    content: mergedContent,
  };

  if (Array.isArray(msg1.toolCalls) || Array.isArray(msg2.toolCalls)) {
    res.toolCalls = [...(msg1.toolCalls ?? []), ...(msg2.toolCalls ?? [])];
  }

  return res;
}

function mergeToolMessages(msg1: any, msg2: any): any {
  const parts1 = Array.isArray(msg1.content) ? msg1.content : [];
  const parts2 = Array.isArray(msg2.content) ? msg2.content : [];
  return {
    role: "tool",
    content: [...parts1, ...parts2],
  };
}
