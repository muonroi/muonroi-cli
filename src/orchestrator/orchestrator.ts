// Multi-provider wired — runtime dispatch via providers/runtime.ts.

import { randomUUID } from "node:crypto";
import type { ModelMessage, ToolSet } from "ai";
import { breadcrumb, getLastOpenPhase } from "../council/crash-breadcrumb.js";
import { recordArtifact } from "../ee/artifact-cache.js";
import { extractSession } from "../ee/extract-session.js";
import {
  bootstrapEEClient,
  getDefaultEEClient,
  getLastSurfacedState,
  updateLastSurfacedState,
} from "../ee/intercept.js";
import { getTenantId } from "../ee/tenant.js";
import { emitTranscriptToDisk } from "../ee/transcript-emit.js";
import { createRun, getActiveRunId, setActiveRunId } from "../flow/run-manager.js";
import { runAnchoredStateRoot } from "../flow/run-root.js";
import { ensureFlowDir } from "../flow/scaffold.js";
import { executeEventHooks } from "../hooks/index";
import type {
  NotificationHookInput,
  PostCompactHookInput,
  PreCompactHookInput,
  SessionEndHookInput,
  SubagentStartHookInput,
  SubagentStopHookInput,
  TaskCompletedHookInput,
  TaskCreatedHookInput,
} from "../hooks/types";
import { shutdownWorkspaceLspManager } from "../lsp/runtime";
import { ensureDefaultMcpServers } from "../mcp/auto-setup.js";
import { getModelInfo, normalizeModelId } from "../models/registry.js";
import { IDEAL_LOOP_DEFAULTS } from "../product-loop/loop-defaults.js";
import { isOAuthCapableProvider } from "../providers/auth/oauth-capable.js";
import { getProviderCapabilities, minimalReasoningProviderOptions } from "../providers/capabilities.js";
import { hasUnknownPrice } from "../providers/custom/catalog.js";
import { getCustomProvider } from "../providers/custom/config.js";
import { discoveryFailureHint } from "../providers/custom/discover.js";
import { apiBaseFor, isProviderDefaultApiBase } from "../providers/endpoints.js";
import { loadKeyForProvider, providerHasSubscriptionLogin } from "../providers/keychain.js";
import {
  authModeForModel,
  createProviderFactory,
  createProviderFactoryAsync,
  detectProviderForModel,
  effectiveRateLimits,
  hasProviderFactory,
  requireRuntimeProvider,
  resolveModelRuntime,
  resolveTemperatureParam,
  shouldDropParam,
} from "../providers/runtime.js";
import { ALL_PROVIDER_IDS, type ProviderId } from "../providers/types.js";
import { addRunSpend, statusBarStore } from "../state/status-bar-store.js";
import {
  appendCompaction,
  appendMessages,
  appendSystemMessage,
  buildChatEntries,
  getLastIdealRun,
  getLastTodoWriteArgs,
  getNextMessageSequence,
  getSessionChainInfos,
  getSessionTotalTokens,
  loadRawTranscript,
  loadSessionChainTranscriptState,
  logInteraction,
  markLatestPendingMessageErrored,
  markMessageCompleted,
  persistApprovedPlan,
  persistIdealRun,
  recordUsageEvent,
  SessionStore,
  sessionUsedFlowWorkflow,
  setLatestCompactionShrink,
} from "../storage/index.js";
import { BashTool } from "../tools/bash";
import { createBuiltinTools } from "../tools/registry.js";
import { type ScheduleDaemonStatus, ScheduleManager, type StoredSchedule } from "../tools/schedule";
import { snapshotFromTodoWriteArgs } from "../tools/todo-write-snapshot.js";
import type {
  AgentMode,
  ChatEntry,
  SessionInfo,
  SessionSnapshot,
  StreamChunk,
  SubagentStatus,
  TaskListSnapshot,
  TaskRequest,
  ToolCall,
  ToolResult,
  UsageSource,
  VerifyRecipe,
  WorkspaceInfo,
} from "../types/index";
import { CacheBreakTracker, isCacheBreakDetectorEnabled } from "../usage/cache-break.js";
import { appendCostLog, CACHE_BREAK_CALLSITE } from "../usage/cost-log.js";
import { appendDecisionLog } from "../usage/decision-log.js";
import { projectCostUSD, sanitizeInputTokens } from "../usage/estimator.js";
import { noticeFirstUnpricedSpend } from "../usage/unpriced-notice.js";
import {
  type BackgroundJobSnapshot,
  delegationNoticeIdentity,
  isBackgroundAutoWakeEnabled,
  maxParallelBackgroundAgents,
  parallelLimitRefusal,
  providerCapacityNote,
} from "../utils/background-jobs.js";
import { scopeGeneratorToIdealRun } from "../utils/ideal-run-scope.js";
import { getLogContext, updateLogContext } from "../utils/log-context.js";
import { isTuiActive, logger } from "../utils/logger.js";
import type { PermissionMode } from "../utils/permission-mode.js";
import {
  type CustomSubagentConfig,
  getAutoCompactAbsoluteFloorTokens,
  getAutoCompactMinNewTokens,
  getAutoCompactThresholdPct,
  getCouncilRounds,
  getCurrentModel,
  getCurrentShellSettings,
  getExplicitModelPreference,
  getModeSpecificModel,
  getProjectSubAgentModel,
  getRoleModel,
  getRoleModels,
  getSubAgentCompactKeepLast,
  getSubAgentCompactThresholdChars,
  isAutoCompactAfterTurnEnabled,
  isCouncilMultiProviderPreferred,
  isModelPinnedByProject,
  isProviderDisabled,
  isRouterSubSessionsEnabled,
  loadUserSettings,
  type ModelRole,
  type SandboxMode,
  type SandboxSettings,
} from "../utils/settings";
import { runSideQuestion, type SideQuestionResult } from "../utils/side-question";
import {
  buildVerifyDetectPrompt,
  inferVerifyProjectProfile,
  normalizeVerifyRecipe,
  shouldTrustDeterministicRecipe,
} from "../verify/entrypoint";
import { runVerifyOrchestration } from "../verify/orchestrator";
import {
  isContextRailEnabled,
  isIdealConversationHandoffEnabled,
  isIdealNlEntryEnabled,
  isIdealToolEntryEnabled,
} from "../workflow/flags.js";
import { createPlanReviewBudget, type PlanReviewBudget } from "../workflow/review-budget.js";
import {
  type AgentOptions,
  type BatchChatCompletionResponse,
  type BatchClientOptions,
  type BatchFunctionTool,
  COUNCIL_COLOR_BG,
  COUNCIL_COLOR_RESET,
  COUNCIL_ROLE_COLORS,
  type LegacyProvider,
  type ProcessMessageObserver,
  type ProcessMessageUsage,
  type ResolvedModelRuntime,
} from "./agent-options";
import type { AskUserAskInfo } from "./ask-user.js";
import { ASK_USER_DISMISSED } from "./ask-user.js";
import {
  AUTO_COMMIT_ATTRIBUTION,
  type AutoCommitResult,
  isAutoCommitEnabled,
  maybeAutoCommitTurn,
  snapshotDirtyPaths,
} from "./auto-commit.js";
import { BatchTurnRunner, type BatchTurnRunnerDeps } from "./batch-turn-runner.js";
import {
  accumulateUsage,
  buildAssistantBatchMessage,
  buildBatchChatCompletionRequest,
  buildBatchName,
  buildToolBatchMessage,
  type ExecutedBatchTool,
  extractJsonObject,
  getBatchUsage,
  hasUsage,
  parseToolArgumentsOrRaw,
  toLocalToolCall,
} from "./batch-utils";
import { runCleanupSteps } from "./cleanup-steps.js";
import { getCompactionFocus } from "./compact-request.js";
import {
  buildMechanicalCompactionStub,
  type CompactionSettings,
  type CompactionUsage,
  createCompactionSummaryMessage,
  DEFAULT_KEEP_RECENT_TOKENS,
  DEFAULT_RESERVE_TOKENS,
  estimateConversationTokens,
  extractUserContent,
  generateCompactionSummary,
  getBilledCompactionUsage,
  getCompactionSummaryText,
  isCompactionSummaryMessage,
  isCompactionThrash,
  isOriginalRequestMessage,
  POST_TURN_MIN_TOKENS,
  prepareCompaction,
  proposeCompaction,
  reconcileCheckpointSummary,
  retainOriginalUserRequest,
  shouldCompactContext,
} from "./compaction";
import {
  enforceCompactionBudget,
  HOST_COMPACTION_STUB_PREFIX,
  type PersistedShrinkSpec,
  toSeqRanges,
} from "./compaction-budget.js";
import { buildCompactionCustomInstructions } from "./compaction-consult.js";
import {
  clearCompactionModelCooldown,
  isCompactionModelCoolingDown,
  markCompactionModelCooldown,
} from "./compaction-model-cooldown.js";
import { markProposerStalled } from "./compaction-stall-notice.js";
import { ConversationState } from "./conversation-state.js";
import { getCouncilContinuationWatchdogMs } from "./council-continuation-budget.js";
import { CouncilManager } from "./council-manager.js";
import { CrossTurnDedup, isCrossTurnDedupEnabled } from "./cross-turn-dedup.js";
import {
  createDelegationLedgerMessage,
  formatDelegationLedger,
  isDelegationLedgerMessage,
} from "./delegation-ledger.js";
import { DelegationManager, withoutInlineResults } from "./delegations";
import { collectDeliverableReport, type DeliverableReport, readHeadCommit } from "./deliverable-gate.js";
import { loadFlowResumeDigest } from "./flow-resume.js";
import { buildHelperReceipt } from "./helper-receipt.js";
import { type AutopilotDecision, resolveAutopilotConfig } from "./ideal-autopilot.js";
import { IdealAutopilotHost, type TurnEnd } from "./ideal-autopilot-host.js";
import { collectSignals, spentSince } from "./ideal-autopilot-signals.js";
import {
  formatIdealAbort,
  formatIdealStatus,
  type IdealCoordinationRun,
  type IdealJob,
  type IdealKillOutcome,
  jobsOfIdealRun,
} from "./ideal-coordination.js";
import { beginInteractivePause, endInteractivePause, isInteractivePaused } from "./interactive-pause.js";
import {
  MessageProcessor,
  type MessageProcessorDeps,
  reinjectTaggedSessionStartAcrossCompaction,
} from "./message-processor.js";
import { lastPersistedSeq } from "./message-seq.js";
import { createNoProgressGuard } from "./no-progress-guard.js";
import {
  type ExecutionRole,
  filterExecutionTools,
  orchestrationEffort,
  selectOrchestratorModel,
  validateWorkerSelection,
} from "./orchestration-policy.js";
import { estimateProjectSizeAt, type ProjectSize } from "./project-size.js";
import { buildSystemPrompt, HARD_MAX_TOOL_ROUNDS, MAX_TOOL_ROUNDS } from "./prompts";
import { getReactiveDelegationThresholdChars, shouldReactivelyEscalate } from "./reactive-delegation.js";
import { getReadPathBudgetCap, ReadPathBudget } from "./read-path-budget.js";
import { RequestHistory } from "./request-history.js";
import { withStreamRetry } from "./retry-stream.js";
import type { SafetyOverrideAskInfo, SafetyOverrideVerdict } from "./safety-askcard.js";
import { salvageSubSessionOutput } from "./salvage-sub-session-output.js";
import {
  deferSessionCost,
  refreshDetachedSpend,
  registerSessionCostOwner,
  resetSessionCost,
  seedSessionCost,
} from "./session-cost.js";
import { StreamRunner, type StreamRunnerDeps } from "./stream-runner.js";
import { noteElidedForCap, type SubAgentCapState } from "./sub-agent-cap.js";
import { type ModelTaskKind, resolveModelForTask } from "./sub-agent-model-tier.js";
import { shouldResumeSubSession } from "./sub-session-resume.js";
import {
  refreshSubSessionToolContract,
  SUB_SESSION_COMPLETION_RULE,
  SUB_SESSION_TOOL_BOUNDARY,
} from "./sub-session-tool-contract.js";
import { compactSubAgentMessages } from "./subagent-compactor.js";
import { setProviderHint } from "./token-counter.js";
import { isToolActivityLive } from "./tool-activity.js";
import type { ToolApprovalAskInfo } from "./tool-approval.js";
import { getToolLimitAutoRecoverCap } from "./tool-limit-auto-recover.js";
import type { ToolLoopCapAsk } from "./tool-loop-cap.js";
import { combineAbortSignals, firstLine, formatSubagentActivity, toToolResult } from "./tool-utils";
import { withTurnLogging } from "./turn-logging.js";
import { hasTurnProgressSince } from "./turn-progress.js";
import { authFanoutRefusal } from "./worker-failure-recovery.js";
import { surfaceWorkerGrounding } from "./worker-grounding.js";

// ---------------------------------------------------------------------------
// Provider implementations
// ---------------------------------------------------------------------------

/**
 * Create a provider factory for the given provider ID using the shared runtime module.
 */
function createProvider(
  providerId: ProviderId,
  apiKey: string,
  baseURL?: string,
  authMode?: AgentOptions["authMode"],
): LegacyProvider {
  return createProviderFactory(providerId, { apiKey, baseURL, authMode }).factory;
}

/**
 * True iff `url` equals the default apiBase of ANY registered provider.
 * Used to detect stale carryover of one provider's default URL into another
 * provider's factory after a /model switch (see setModel + setApiKey).
 *
 * Delegates to the endpoints module so the rule has one definition — it also
 * gates the user-override precedence in `resolveFactoryBaseURL`, and the two
 * drifting apart would silently re-break custom gateways.
 */
const isAnyProviderApiBase = isProviderDefaultApiBase;

const TITLE_SYSTEM_PROMPT = `You are a session-naming assistant. Given the first message a user sent to an AI coding assistant, produce a short session title.

Rules:
- 5-7 words that capture the essence of the request (the goal, not the phrasing).
- Same language as the user's message (English request → English title, Vietnamese → Vietnamese, etc.).
- Title Case for languages that use it; natural casing otherwise.
- No surrounding quotes, no trailing punctuation, no emoji, no markdown.
- Output ONLY the title text — nothing else.`;

/** Deterministic fallback title: truncated first user message, or "" when the
 *  message is empty or a JSON-ish payload (so the caller leaves title = NULL
 *  and the picker renders a clean "(untitled)" instead of a literal "{}"). */
export function fallbackTitle(userMessage: string): string {
  const trimmed = userMessage.trim();
  if (!trimmed) return "";
  // JSON object/array payloads (programmatic first messages) make useless titles.
  if (/^[{[]/.test(trimmed) && /[}\]]$/.test(trimmed)) return "";
  return trimmed.slice(0, 60).trim();
}

/** Strip quotes/backticks, collapse whitespace, drop trailing punctuation, cap at ~60 chars. */
function sanitizeTitle(raw: string): string {
  let t = raw.trim().split("\n")[0]?.trim() ?? "";
  t = t.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "");
  t = t
    .replace(/\s+/g, " ")
    .replace(/[.,:;!?…]+$/g, "")
    .trim();
  if (t.length > 60) t = t.slice(0, 60).trim();
  return t;
}

/**
 * Generate a session title with a single lightweight LLM call on the current
 * session model. Falls back to a truncated first-message title on any failure.
 */
async function genTitle(
  userMessage: string,
  modelId: string,
  /** Prompt-cache affinity id (resolveModelRuntime `cacheSessionId`); metering unchanged. */
  cacheSessionId?: string,
): Promise<{ title: string; modelId: string; usage?: { totalTokens?: number } }> {
  try {
    const { generateTextStreamed } = await import("../providers/streamed-generate.js");
    const runtime = resolveModelRuntime(modelId, { stage: "title", cacheSessionId });
    const snippet = userMessage.length > 1500 ? `${userMessage.slice(0, 1500)}…` : userMessage;

    // A title is a ≤60-char fixed shape — reasoning on it is pure waste. On
    // glm-4.7 (z.ai's coding endpoint force-thinks) one title burned 1357 output
    // tokens against this call's own `maxOutputTokens: 64`.
    const titleProviderOptions = minimalReasoningProviderOptions(runtime);

    // Stream + collect (NOT generateText): codex/oauth 400s non-stream requests.
    const { text, usage } = await generateTextStreamed({
      model: runtime.model,
      system: TITLE_SYSTEM_PROMPT,
      prompt: `User's first message:\n\n${snippet}\n\nTitle:`,
      ...resolveTemperatureParam(runtime, 0.3),
      // `shouldDropParam` — NOT the raw catalog flag. It already mirrors
      // `supportsMaxOutputTokens`, and additionally honours the OAuth registry's
      // `unsupportedParams`, which the flag alone cannot see. Gating on the flag
      // meant a title call still sent `maxOutputTokens` to a codex/OAuth endpoint
      // that rejects it — a 400 swallowed by the catch below into a fallback
      // title. Same bypass class as the council max_output_tokens 400.
      ...(shouldDropParam(runtime, "maxOutputTokens") ? {} : { maxOutputTokens: 64 }),
      ...(titleProviderOptions ? { providerOptions: titleProviderOptions } : {}),
    });

    const title = sanitizeTitle(text ?? "");
    if (title) {
      return { title, modelId, usage };
    }
    console.error(`[orchestrator/genTitle] title generation returned empty text (model=${modelId}); using fallback`);
  } catch (err) {
    console.error(
      `[orchestrator/genTitle] title generation failed (model=${modelId}): ${(err as Error)?.message}; using fallback`,
    );
  }
  return { title: fallbackTitle(userMessage), modelId };
}

/** Test-only handle on the private title generator. @internal */
export const __testGenTitle = genTitle;

async function toolSetToBatchTools(_tools: ToolSet): Promise<BatchFunctionTool[]> {
  // Batch API not supported with Anthropic in Phase 0. Phase 1 may add this.
  throw new Error("Batch API not available in Phase 0. Use standard streaming mode.");
}

async function createBatch(_opts: BatchClientOptions & { name?: string }): Promise<{ batch_id: string }> {
  throw new Error("Batch API not available in Phase 0. Use standard streaming mode.");
}

async function addBatchRequests(
  _opts: BatchClientOptions & { batchId: string; batchRequests: unknown[] },
): Promise<void> {
  throw new Error("Batch API not available in Phase 0. Use standard streaming mode.");
}

async function pollBatchRequestResult(
  _opts: BatchClientOptions & { batchId: string; batchRequestId: string },
): Promise<unknown> {
  throw new Error("Batch API not available in Phase 0. Use standard streaming mode.");
}

function getBatchChatCompletion(_result: unknown): BatchChatCompletionResponse {
  throw new Error("Batch API not available in Phase 0. Use standard streaming mode.");
}

function createTools(
  _bash: unknown,
  _provider: LegacyProvider,
  _mode: unknown,
  _opts?: {
    executionRole?: ExecutionRole;
    hasWakePoll?: boolean;
    credentialedProvider?: ProviderId;
    runTask?: (request: TaskRequest, abortSignal?: AbortSignal) => Promise<ToolResult>;
    runDelegation?: (request: TaskRequest, abortSignal?: AbortSignal) => Promise<ToolResult>;
    readDelegation?: (
      id: string,
      artifact?: import("../types/index.js").DelegationArtifactReadInput,
    ) => Promise<ToolResult>;
    sendDelegation?: (
      id: string,
      message: string,
      replyTo: string | undefined,
      toolCallId: string,
      signal?: AbortSignal,
      writeScope?: string[],
    ) => Promise<ToolResult>;
    acceptDelegation?: (input: import("../types/index.js").DelegationAcceptanceInput) => Promise<ToolResult>;
    startCouncil?: (input: {
      topic: string;
      reason: string;
      context: string;
      outputContract: string;
    }) => Promise<ToolResult>;
    startPlanReview?: import("../workflow/async-plan-review.js").AsyncPlanReviewHost["startPlanReview"];
    readPlanReview?: import("../workflow/async-plan-review.js").AsyncPlanReviewHost["readPlanReview"];
    /** Host-recorded evidence of the session's finished workers, for the FLOW verify council. */
    verifyWorkerEvidence?: () => Promise<string>;
    deliverableReport?: () => Promise<DeliverableReport | null>;
    planReviewBudget?: PlanReviewBudget;
    listDelegations?: () => Promise<ToolResult>;
    killDelegation?: (id: string) => Promise<ToolResult>;
    scheduleManager?: unknown;
    subagents?: unknown[];
    sendTelegramFile?: (filePath: string) => Promise<ToolResult>;
    sessionId?: string;
    modelId?: string;
  },
): ToolSet {
  return createBuiltinTools(_bash as BashTool, (_mode ?? "agent") as AgentMode, {
    executionRole: _opts?.executionRole,
    hasWakePoll: _opts?.hasWakePoll,
    credentialedProvider: _opts?.credentialedProvider,
    runTask: _opts?.runTask,
    runDelegation: _opts?.runDelegation,
    readDelegation: _opts?.readDelegation,
    sendDelegation: _opts?.sendDelegation,
    acceptDelegation: _opts?.acceptDelegation,
    startCouncil: _opts?.startCouncil,
    startPlanReview: _opts?.startPlanReview,
    readPlanReview: _opts?.readPlanReview,
    verifyWorkerEvidence: _opts?.verifyWorkerEvidence,
    deliverableReport: _opts?.deliverableReport,
    planReviewBudget: _opts?.planReviewBudget,
    listDelegations: _opts?.listDelegations,
    killDelegation: _opts?.killDelegation,
    modelId: _opts?.modelId,
    sessionId: _opts?.sessionId,
  });
}

// ---------------------------------------------------------------------------
// END Plan 00-05 provider implementations
// (Phase 12.3 — `buildVisionUserMessages` was inlined into StreamRunner;
// vision is an anti-feature per PROJECT.md Out-of-Scope so the helper is gone.)
// ---------------------------------------------------------------------------

// ============================================================================
// Agent class — fields, constructor, session management, core processing loop
// ============================================================================

export class Agent {
  private provider: LegacyProvider | null = null;
  private providerId: ProviderId = null!;
  private apiKey: string | null = null;
  private baseURL: string | null = null;
  private bash: BashTool;
  private delegations: DelegationManager;
  private _helperParentSessionId: string | null = null;
  private _planReviewAllowance?: { owner: string | undefined; cwd: string; budget: PlanReviewBudget };

  private requestPlanReviewBudget(): PlanReviewBudget | undefined {
    if (this.executionRole !== "orchestrator") return undefined;
    const owner = this.session?.id,
      cwd = this.bash.getCwd();
    if (
      !this._planReviewAllowance ||
      this._planReviewAllowance.owner !== owner ||
      this._planReviewAllowance.cwd !== cwd
    ) {
      this._planReviewAllowance = { owner, cwd, budget: createPlanReviewBudget() };
    }
    return this._planReviewAllowance.budget;
  }
  private _helperParentCwd: string | null = null;
  private schedules: ScheduleManager;
  private sessionStore: SessionStore | null = null;
  private workspace: WorkspaceInfo | null = null;
  private session: SessionInfo | null = null;
  /** Every message with its SQLite seq, kept aligned by construction (conversation-state.ts). */
  private conversation = new ConversationState();
  private abortController: AbortController | null = null;
  /** UI-registered live-queue steer drain; see Agent.setSteerDrain. */
  private steerDrain: (() => { text: string }[]) | null = null;
  /** UI-registered hand-back for steers a killed request never answered; see Agent.setSteerRestore. */
  private steerRestore: ((texts: string[]) => void) | null = null;
  /**
   * Steers drained into the request that is currently in flight (the latest
   * prepareStep's drain only: a later prepareStep proves the earlier request
   * completed). If the turn watchdog kills that request they were never
   * answered and are handed back instead of silently dropped.
   */
  private _steersInFlight: string[] = [];
  private maxToolRounds: number;
  private hardMaxToolRounds: number;
  private readonly explicitStepLimit?: number;
  /** Original hard ceiling at construction — bounds auto-compaction extension. */
  private _initialHardMaxToolRounds = 0;
  private mode: AgentMode = "agent";
  private modelId: string;
  private readonly executionRole: ExecutionRole;
  /** Primary TUI/headless agent: owns the status bar's session total (see session-cost.ts). */
  private readonly ownsSessionCost: boolean;
  private readonly hasWakePoll: boolean;
  private readonly requestedReasoningEffort?: import("../types/index.js").ReasoningEffort;
  private maxTokens: number;
  private planContext: string | null = null;
  private subagentStatusListeners = new Set<(status: SubagentStatus | null) => void>();
  private sendTelegramFile: ((filePath: string) => Promise<ToolResult>) | null = null;
  private batchApi = false;
  private sessionStartHookFired = false;
  /** PIL context for current turn — set after runPipeline, cleared after recordUsage. */
  private _pilActive = false;
  private _pilEnrichmentDelta = 0;
  /**
   * Breakdown of the system prompt + messages + tools sent on the last call.
   * Captured immediately before streamText and consumed by recordUsage to
   * attach to the cost-log entry. Cleared after recordUsage so subsequent
   * non-message calls don't reuse stale data.
   */
  private _lastPromptBreakdown: Record<string, number> | null = null;
  /**
   * Phase O1 — JSON-shape of the providerOptions object on the most
   * recent streamText call. Captured immediately before streamText and
   * consumed by recordUsage; cleared after. Cost-leak forensics surfaces
   * this so we can answer "did this billed call carry store=true?" etc.
   */
  private _lastProviderOptionsShape: string | null = null;
  /**
   * Feature B2 — pending `enter_ideal` request. The `enter_ideal` tool cannot
   * itself stream the top-level product loop (it runs inside the tool phase), so
   * its handler records the consolidated idea here and returns a ToolResult. After
   * the current turn's tool phase completes, processMessage checks this field and
   * dispatches runProductLoopV1, streaming its chunks and clearing the flag.
   */
  private _pendingEnterIdeal: { idea: string } | null = null;
  /**
   * The `/ideal start` this orchestrator is coordinating, ONLY for an agent with
   * no session store (`persistSession: false`). With a session the run record
   * lives in the session's saved history (`persistIdealRun`), so it survives a
   * restart/resume and cannot leak into another session — see `readIdealRun`.
   */
  private unsavedIdealRun: IdealCoordinationRun | null = null;
  /** Workers stopped by /ideal abort: their cancellation notice is recorded, never a wake. */
  private readonly abortedIdealJobIds = new Set<string>();
  private _idealAutopilot: IdealAutopilotHost | null = null;
  /** External abort context from src/index.ts SIGINT handler (TUI-04). */
  private externalAbortContext: import("./abort.js").AbortContext | null = null;
  /** Pending calls log for Pitfall 9 staged-write tracking. */
  private pendingCalls: import("./pending-calls.js").PendingCallsLog | null = null;
  /** Active permission mode — controls which tool calls auto-approve vs require user confirmation. */
  private permissionMode: PermissionMode = "safe";
  /**
   * Read-only view of the effective permission mode.
   *
   * The field is `private` and the only other accessor is the getter inside
   * `_buildMessageProcessorDeps()` — itself private — so the security-relevant
   * invariant "the session is not left elevated after the work that justified
   * the elevation has ended" was not assertable from outside the class at all.
   * A test could only reach it by casting `private` away, which would keep
   * passing if the field were renamed or removed; that is exactly the kind of
   * test this repo has been burned by. This getter is the contract instead.
   *
   * Deliberately read-only: exposing a setter would create a new way to elevate
   * permissions from outside the class, which is the opposite of the point.
   * @testonly-seam (production reads go through `_buildMessageProcessorDeps`)
   */
  get effectivePermissionMode(): PermissionMode {
    return this.permissionMode;
  }
  /** Host UI/CLI only; no native/model tool exposes permission elevation. */
  async setPermissionModeFromUser(mode: PermissionMode): Promise<number> {
    if (!["safe", "auto-edit", "yolo"].includes(mode)) throw new Error("Invalid user permission mode.");
    const previous = this.permissionMode;
    this.permissionMode = mode;
    this.permissionElevationRestoreTo = null;
    const workersUpdated = await this.delegations.setPermissionMode(mode);
    await appendDecisionLog({
      ts: Date.now(),
      sessionId: this.session?.id,
      kind: "permission-mode",
      taken: true,
      reason: "Explicit user permission selection",
      meta: { previous, mode, workersUpdated },
    });
    return workersUpdated;
  }
  /**
   * Number of autonomous-execution elevation scopes currently open. See
   * `beginAutonomousElevation`.
   *
   * Instance state, NOT module state and NOT a closure inside
   * `runProductLoopV1`: the counter must be scoped to exactly the thing it
   * guards, which is this instance's `permissionMode`. Module scope would make
   * two Agents share one counter; a `runProductLoopV1`-local counter would
   * start a fresh one per run, and `/ideal` re-enters (the `enter_ideal` tool
   * dispatches `runProductLoopV1` from inside a `processMessage` turn), so a
   * per-run counter would reintroduce exactly this bug across nested runs.
   */
  private permissionElevationDepth = 0;
  /**
   * The mode to put back when the LAST scope closes — set only when a scope
   * actually promoted `safe` -> `auto-edit`, so the mechanism is a strict no-op
   * for a session that was already `auto-edit` or `yolo`.
   */
  private permissionElevationRestoreTo: PermissionMode | null = null;

  /**
   * Open an autonomous-execution elevation scope (`/ideal` only).
   *
   * `/ideal`'s consent boundary is the preflight plan-approval askcard; once the
   * PO approves, the sprint's implement turn must apply file mutations without a
   * per-tool prompt, because in the driven product-loop context nothing answers
   * a `tool_approval_request` and the turn wedges forever. Elevating
   * `safe` -> `auto-edit` for the duration of that work is the fix; catastrophic
   * bash stays hard-blocked by permission-mode's CATASTROPHIC_PATTERNS in every
   * mode, and `yolo` is left alone.
   *
   * WHY DEPTH-COUNTED rather than the per-call `const prev = permissionMode;
   * ... finally { permissionMode = prev }` this replaces: that pattern is
   * correct only while the scopes strictly nest, and here they provably do not.
   * `sprint-runner.ts` races the isolated implement child against a wall-clock
   * deadline (`runIsolatedImplWithDeadline` -> `withIsolatedImplDeadline` ->
   * `Promise.race([work, deadline])`, sprint-runner.ts:1088). When the deadline
   * wins, the caller moves on while `work` is STILL LIVE — `controller.abort()`
   * is best-effort, and the abandoned child was measured still streaming and
   * billing for 220s / 32 steps / 29.8% of a run's spend after the run had been
   * declared dead. Its `finally` therefore lands at an arbitrary point inside a
   * later turn's elevation scope. With save/restore, the later scope captures
   * the ALREADY-ELEVATED `auto-edit` as its `prev`, the abandoned child restores
   * `safe` first, and the later scope's restore then puts `auto-edit` BACK —
   * leaving the session able to write files without asking, after every piece of
   * work that justified it has ended. Depth counting is order-independent:
   * whoever closes last restores the mode captured by whoever opened first.
   *
   * Both `/ideal` elevation sites (`processMessageFn` and `runIsolatedTask` in
   * `runProductLoopV1`) MUST go through this pair. A fix applied to only one of
   * them leaves the leak alive across the cross-site interleaving, which is the
   * reachable one. Covered by `permission-elevation.test.ts`.
   *
   * Pair every call with `endAutonomousElevation()` in a `finally`.
   */
  private beginAutonomousElevation(): void {
    if (this.permissionElevationDepth === 0 && this.permissionMode === "safe") {
      this.permissionElevationRestoreTo = this.permissionMode;
      this.permissionMode = "auto-edit";
    }
    this.permissionElevationDepth += 1;
  }

  /** Close an elevation scope; restores the original mode when the last one closes. */
  private endAutonomousElevation(): void {
    if (this.permissionElevationDepth === 0) {
      // Unbalanced release — a `finally` ran without its `begin`. Never let the
      // counter go negative: a negative depth would make the NEXT begin fail its
      // 0-check and silently skip the elevation, so a bookkeeping bug would turn
      // into a permission bug. Loud, because this is security-adjacent state.
      logger.error("orchestrator", "endAutonomousElevation called with no open elevation scope", {
        permissionMode: this.permissionMode,
      });
      return;
    }
    this.permissionElevationDepth -= 1;
    if (this.permissionElevationDepth > 0) return;
    const restoreTo = this.permissionElevationRestoreTo;
    this.permissionElevationRestoreTo = null;
    // Only restore when we actually promoted. If a future code path gains the
    // ability to change permissionMode mid-flight, an unconditional restore
    // could push the session BACK UP to a mode the user had just left (e.g. we
    // captured `yolo`, the user switched to `safe`, we restore `yolo`) — failing
    // open. Restoring only a promotion we made can only ever move the session
    // toward MORE restrictive, which is the safe direction to be wrong in.
    if (restoreTo !== null) this.permissionMode = restoreTo;
  }
  /** Flow run init promise — awaited before first message turn. */
  private _flowReady: Promise<void> | null = null;
  /**
   * History was just reloaded from storage, where the host-carried delegation
   * ledger never lives (seq=null, not persisted), so main must regenerate it
   * from the registry before its next model call. See
   * `restoreDelegationLedgerIfPending`.
   */
  private _delegationLedgerRestorePending = false;
  /** Active .muonroi-flow/ run ID for this session. */
  private _activeRunId: string | null = null;
  /** Resume digest loaded from active flow run state.md. */
  private _resumeDigest: string | null = null;
  private readonly _requestHistory = new RequestHistory();
  /**
   * Phase 12.1-02: All council state (synthesis/continuation flags, resolver
   * + buffer maps, stats) lives inside CouncilManager. Agent holds one ref.
   */
  private councilManager: CouncilManager;
  /** Whether compaction already ran during the current turn (prevents double-compact). */
  private _compactedThisTurn = false;
  /** Guard: OAuth provider init runs at most once per Agent instance. */
  private _oauthInitDone = false;
  /** Set when a subscription login exists but its tokens would not load (fail-closed branch of _initOAuthProvider). */
  private _subscriptionLoginUnloadable = false;
  private promptCacheSeed?: string;
  private authMode?: import("../providers/subscription-fallback.js").ProviderAuthMode;
  /** P0 native observation: warning IDs surfaced earlier in this session — sent as intent_context.priorWarningIdsInSession. */
  private _priorWarningIdsInSession = new Set<string>();
  /** EE session guidance: structured warnings accumulated across turns — injected into model context at turn start. Keyed by principle_uuid to deduplicate. */
  private _sessionEEGuidance = new Map<
    string,
    { toolName: string; message: string; why: string; confidence: number }
  >();
  /** P0 native observation: rolling buffer of assistant reasoning text in current turn — last 200 chars sent as intent_context.assistantReasoningExcerpt. */
  private _turnAssistantReasoning = "";
  /** Per-call correlation id for top-level streamText; set in MessageProcessor, consumed by recordUsage / onFinish llm-done. */
  private _currentCallId = "";
  /** P0 native observation: first 200 chars of the user's current turn — sent as intent_context.userGoalExcerpt to PreToolUse. */
  private _turnUserGoalExcerpt = "";
  /** Compaction statistics tracking count and total tokens saved. */
  private _compactionStats: { count: number; totalSaved: number } = { count: 0, totalSaved: 0 };
  /** Prompt-cache regression detector over top-level `message` calls (main + detached worker loops). */
  private readonly _cacheBreaks = new CacheBreakTracker();
  /** Token count immediately after the last successful compaction (or null if none yet this
   *  session). Used by the cross-turn anti-thrash guard in postTurnCompact. */
  private _lastCompactionTokensAfter: number | null = null;
  /**
   * Pinned message sequences. A pinned user message is preserved verbatim across
   * compaction — it is re-injected as a system note immediately after the
   * compaction summary, so the model still sees the original wording.
   * V1 only supports user messages (avoids splitting tool-call/result pairs).
   */
  private _pinnedSeqs = new Set<number>();
  /** One-shot cwd note injected at the start of the next processMessage turn after setCwd(). Cleared after injection. */
  private _pendingCwdNote: string | null = null;

  // Phase C3: cross-turn tool-output dedup. One instance per session; bumped
  // on each user turn. Lazily initialized so disabled-via-env path stays cheap.
  private _crossTurnDedup: CrossTurnDedup | null = isCrossTurnDedupEnabled() ? new CrossTurnDedup() : null;
  // Reactive sub-session escalation: the PREVIOUS turn's cumulative tool-output
  // chars (from the top-level cap), reported by the tool engine at turn end and
  // read at the next turn's route decision. See reactive-delegation.ts.
  private _lastTurnToolChars = 0;
  // Instrument (cold-first-turn measurement): ordinal of the top-level turn whose
  // tool load was last reported. Lets telemetry distinguish a turn-1 blow-up
  // (which reactive escalation CANNOT isolate) from a later one (which it can).
  // Gates the decision to build an in-turn checkpoint. See CONTEXT-CONTROL-LAYERS.md.
  private _turnLoadOrdinal = 0;
  // Phase C4 — input-keyed read-path budget. Complements C3 (output hash) by
  // catching re-reads of files the agent edited between rounds. Disabled
  // when MUONROI_MAX_READS_PER_PATH=0.
  private _readBudget: ReadPathBudget | null = (() => {
    const cap = getReadPathBudgetCap();
    return cap > 0 ? new ReadPathBudget(cap) : null;
  })();

  constructor(
    apiKey: string | undefined,
    baseURL?: string,
    model?: string,
    maxToolRounds?: number,
    options: AgentOptions = {},
  ) {
    this.authMode = options.authMode;
    this.explicitStepLimit = options.explicitStepLimit;
    this.promptCacheSeed = options.promptCacheSeed;
    this.baseURL = baseURL || null;
    this.bash = new BashTool(process.cwd(), {
      workerScope: options.executionRole === "worker",
      sandboxMode: options.sandboxMode ?? "off",
      sandboxSettings: options.sandboxSettings,
      shellSettings: options.shellSettings ?? getCurrentShellSettings(),
    });
    const transientOwnerId = randomUUID();
    const delegationCwdAtStart = this.bash.getCwd();
    this.delegations = new DelegationManager(
      () => this.bash.getCwd(),
      () => this._helperParentSessionId ?? this.session?.id ?? transientOwnerId,
      // Registry scope belongs to the owner, not its mutable tool cwd.
      () => this._helperParentCwd ?? this.session?.cwdAtStart ?? delegationCwdAtStart,
    );
    // The bash sleep-poll guard must see delegations too, not just shells.
    this.bash.setBackgroundJobProbe(async () =>
      (await this.delegations.list()).some((delegation) => delegation.status === "running"),
    );
    // Phase 12.1-02: council state + helpers live in CouncilManager. DI via
    // getter callbacks so the manager reads live Agent state without holding
    // a circular reference to the Agent instance.
    this.councilManager = new CouncilManager({
      getModelId: () => this.modelId,
      getSessionId: () => this.session?.id ?? null,
      hasSessionStore: () => this.sessionStore !== null,
      getMessages: () => this.conversation.view(),
      getBash: () => this.bash,
      getMode: () => this.mode,
    });

    const initialMode: AgentMode = "agent";
    this.executionRole = options.executionRole ?? "orchestrator";
    this.ownsSessionCost = options.ownsSessionCost === true;
    this.hasWakePoll = options.hasWakePoll === true;
    // Live getter: follows rotations and sub-session forks of this agent.
    if (this.ownsSessionCost) registerSessionCostOwner(() => this.session?.id);
    this.requestedReasoningEffort = options.reasoningEffort;
    const preferredModel =
      model?.trim() ||
      (this.executionRole === "orchestrator" ? getExplicitModelPreference(initialMode)?.modelId : undefined);
    const requestedModel = normalizeModelId(preferredModel || getCurrentModel(initialMode));
    if (this.executionRole === "orchestrator" && !getModelInfo(requestedModel)) {
      throw new Error(
        `Unknown orchestrator model "${requestedModel}". Select a catalog model/provider; no implicit model substitution is allowed.${discoveryFailureHint(requestedModel)}`,
      );
    }
    this.modelId =
      this.executionRole === "orchestrator"
        ? selectOrchestratorModel(detectProviderForModel(requestedModel), undefined, undefined, preferredModel).id
        : requestedModel;
    this.providerId = detectProviderForModel(this.modelId);
    setProviderHint(this.providerId);
    if (apiKey) {
      this.setApiKey(apiKey, baseURL);
    }
    this.schedules = new ScheduleManager(
      () => this.bash.getCwd(),
      () => this.modelId,
    );
    const settings = loadUserSettings();
    this.maxToolRounds = maxToolRounds || settings.maxToolRounds || MAX_TOOL_ROUNDS;
    const baseHardMax = settings.hardMaxToolRounds || HARD_MAX_TOOL_ROUNDS;
    this.hardMaxToolRounds = Math.max(Math.floor(this.maxToolRounds * 1.5), baseHardMax);
    // Baseline captured so auto-compaction ceiling extension (see
    // extendHardCeilingForAutoCompaction) is bounded relative to the ORIGINAL
    // hard cap and cannot grow without limit across a runaway turn.
    this._initialHardMaxToolRounds = this.hardMaxToolRounds;
    const envMax = Number(process.env.MUONROI_MAX_TOKENS);
    this.maxTokens = Number.isFinite(envMax) && envMax > 0 ? envMax : 16_384;
    this.batchApi = options.batchApi ?? false;
    // TUI-04: wire external abort context and pending calls log if provided.
    this.externalAbortContext = options.abortContext ?? null;
    this.pendingCalls = options.pendingCalls ?? null;
    this.permissionMode = options.permissionMode ?? "safe";
    ensureDefaultMcpServers();
    // Pre-warm the always-on MCP servers in the BACKGROUND so they're pooled
    // before the first user turn. npx stdio servers (filesystem/memory)
    // cold-start >2.5s and would otherwise miss the first turn's build deadline
    // (shown as "MCP unavailable: ... still connecting — available next turn").
    // Empty-message smart-filter keeps only the baseline (drops browser/web
    // categories) so we don't speculatively spawn playwright/tavily. Fire-and-
    // forget; the pool handles errors and the per-turn acquire still connects on
    // demand if this is skipped.
    void (async () => {
      try {
        const [{ warmMcpClients }, { loadMcpServers }, { filterMcpServersByMessage }] = await Promise.all([
          import("../mcp/client-pool.js"),
          import("../utils/settings.js"),
          import("../mcp/smart-filter.js"),
        ]);
        warmMcpClients(filterMcpServersByMessage(loadMcpServers(), ""));
      } catch (err) {
        logger.error("orchestrator", "MCP pre-warm skipped", { error: err });
      }
    })();

    if (options.persistSession !== false) {
      this.sessionStore = new SessionStore(this.bash.getCwd());
      this.workspace = this.sessionStore.getWorkspace();
      this.session = this.sessionStore.openSession(options.session, this.modelId, this.mode, this.bash.getCwd());
      this.mode = this.session.mode;
      // Session total in the status bar: a resumed session carries its prior
      // spend (seeded off the startup path); a new one starts at the run.
      // Only the primary agent: another in-process agent (Telegram) must not
      // replace the total with its own session's spend.
      if (this.ownsSessionCost) {
        if (options.session === undefined) resetSessionCost();
        else {
          const sessionId = this.session.id;
          const openedAt = new Date().toISOString();
          deferSessionCost(() => seedSessionCost(sessionId, openedAt));
        }
      }
      const transcript = loadSessionChainTranscriptState(this.session.id);
      this.conversation.restore(transcript.messages, transcript.seqs);
      // --session / session-picker relaunch: background workers outlive this
      // process (durable job records), but the ledger did not survive it.
      this._delegationLedgerRestorePending = options.session !== undefined;
      this.sessionStore.setModel(this.session.id, this.modelId);

      // Flow run setup — fire-and-forget, awaited before first message turn.
      this._flowReady = this._initFlow();
    }
  }

  /**
   * Initialize .muonroi-flow/ run for this session.
   * Fail-open: any error sets _activeRunId = null silently.
   */
  private async _initFlow(): Promise<void> {
    await bootstrapEEClient().catch(() => {});
    try {
      const flowDir = await ensureFlowDir(this.bash.getCwd());
      const existing = await getActiveRunId(flowDir);
      if (existing) {
        this._activeRunId = existing;
        return;
      }
      const run = await createRun(flowDir);
      await setActiveRunId(flowDir, run.id);
      this._activeRunId = run.id;
    } catch {
      this._activeRunId = null;
    }

    // Load resume digest for PIL context injection (fail-open).
    try {
      this._resumeDigest = await loadFlowResumeDigest(this.bash.getCwd());
    } catch {
      this._resumeDigest = null;
    }
  }

  getModel(): string {
    return this.modelId;
  }

  getExecutionRole(): ExecutionRole {
    return this.executionRole;
  }

  getReasoningEffort(): import("../types/index.js").ReasoningEffort | undefined {
    return (
      this.requestedReasoningEffort ??
      (this.executionRole === "orchestrator" ? orchestrationEffort(this.modelId) : undefined)
    );
  }

  /**
   * Register (or clear with null) the UI callback that drains messages typed
   * while a turn is streaming, for mid-turn steering injection. Called from the
   * TUI when MUONROI_STEER_INJECTION is enabled.
   */
  setSteerDrain(fn: (() => { text: string }[]) | null): void {
    this.steerDrain = fn;
  }

  /**
   * Register (or clear with null) the UI callback that takes back messages that
   * were drained into a request the turn watchdog then killed, so the user's
   * words are re-queued as a normal follow-up rather than lost.
   */
  setSteerRestore(fn: ((texts: string[]) => void) | null): void {
    this.steerRestore = fn;
  }

  /**
   * Drop an abort controller that is already aborted and has no live turn
   * behind it. A user-initiated turn calls this before starting: when the
   * previous turn was killed while its provider call ignored the abort, that
   * turn's own `finally` never ran, the aborted controller stayed on the agent,
   * and every later `processMessage` threw at `routingController.signal
   * .throwIfAborted()` before logging anything (session 7f24048ad75d: 21 typed
   * messages, zero turns). Only the host's top-level entry may call this: it
   * runs after the UI's own in-flight guard, so no owner is mid-run.
   */
  releaseStaleAbort(): boolean {
    const stale = this.abortController;
    if (!stale?.signal.aborted) return false;
    logger.warn("orchestrator", "Released an aborted turn controller left behind by a killed turn", {
      sessionId: this.session?.id,
      reason: String(stale.signal.reason ?? "unknown").slice(0, 200),
    });
    this.abortController = null;
    return true;
  }

  getActiveRunId(): string | null {
    return this._activeRunId;
  }

  /**
   * Point the agent at `model`, re-resolving the provider when the new model
   * belongs to a different one.
   *
   * EVERY path that changes `this.modelId` must go through here. Changing the
   * id alone leaves `providerId` / `provider` / `baseURL` / `apiKey` describing
   * the PREVIOUS provider, so the next turn POSTs the new model to the old
   * provider's endpoint — which rejects it as unknown (session 0c6728ba1a25:
   * `gpt-5.4` sent to api.x.ai → 404 "The model gpt-5.4 does not exist", a
   * wiring bug that reads like a bad model name). `setMode` used to do exactly
   * that; it now calls this too.
   *
   * Session persistence is NOT done here — callers own that, because setMode
   * writes mode+model together.
   */
  private _applyModelId(model: string): void {
    const requestedModel = normalizeModelId(model);
    if (this.executionRole === "orchestrator" && !getModelInfo(requestedModel)) {
      throw new Error(
        `Unknown orchestrator model "${requestedModel}". Select a catalog model/provider; no implicit model substitution is allowed.${discoveryFailureHint(requestedModel)}`,
      );
    }
    this.modelId =
      this.executionRole === "orchestrator"
        ? selectOrchestratorModel(detectProviderForModel(requestedModel), undefined, undefined, requestedModel).id
        : requestedModel;
    const newProviderId = detectProviderForModel(this.modelId);
    if (newProviderId !== this.providerId) {
      this.providerId = newProviderId;
      setProviderHint(this.providerId);
      // Drop this.baseURL when it points at a DIFFERENT provider's default
      // apiBase — otherwise the rebuilt factory binds the new provider's
      // strategy to the OLD provider's URL, sending requests to the wrong
      // host. Evidence: session 2492d6579b1d — user switched defaultProvider
      // (via UI), this.baseURL was still the old provider's apiBase from
      // startup, the rebuilt strategy factory was created with that stale
      // baseURL, and requests landed at the wrong host which rejected the
      // model id.
      // A custom (non-default) URL is dropped too: a base URL always belongs to
      // ONE provider, so a third-party gateway configured for anthropic is not
      // a valid endpoint for deepseek. Keeping it sent every post-switch request
      // to the gateway with the new provider's key. The new provider's own URL
      // is re-resolved when the factory is rebuilt — `resolveFactoryBaseURL`
      // reads `providers.<id>.baseURL`, and each strategy falls back to its
      // default apiBase — so clearing here loses nothing.
      this.baseURL = null;
      // Provider changed — DEFER factory construction. The current this.apiKey
      // belongs to the PREVIOUS provider (or is the "oauth" OAuth sentinel) and
      // is invalid for the new one. Rebuilding here with it sent provider A's
      // key to provider B → 401 "Authentication Fails, your api key … is
      // invalid" on the next chat, for EVERY TUI provider switch (evidence:
      // routing log routed to "deepseek-v4-flash via deepseek" with a
      // non-deepseek key; and the "oauth" leak in session ff932f8568e8). Clear
      // the stale key, null the provider, and re-arm _initOAuthProvider, which
      // resolves the NEW provider's own key (or OAuth tokens) before the next
      // turn (message-processor calls initOAuthProvider at turn start).
      this.apiKey = null;
      this.provider = null;
      this._oauthInitDone = false;
      this.authMode = undefined;
    }
  }

  setModel(model: string): void {
    this._applyModelId(model);
    if (this.sessionStore && this.session) {
      this.sessionStore.setModel(this.session.id, this.modelId);
      this.session = this.sessionStore.getRequiredSession(this.session.id);
    }
  }

  getMode(): AgentMode {
    return this.mode;
  }

  getSandboxMode(): SandboxMode {
    // Sandbox has been removed; BashTool.getSandboxMode() always returns "off".
    return this.bash.getSandboxMode();
  }

  setSandboxMode(_mode: SandboxMode): void {
    // No-op: sandbox has been removed. BashTool no longer has a mutable sandbox mode.
    // Will be re-implemented when the new sandbox is ready.
  }

  getSandboxSettings(): SandboxSettings {
    return this.bash.getSandboxSettings();
  }

  setSandboxSettings(settings: SandboxSettings): void {
    this.bash.setSandboxSettings(settings);
  }

  setMode(mode: AgentMode): void {
    if (mode !== this.mode) {
      this.mode = mode;
      const modeModel =
        this.executionRole === "orchestrator" ? getExplicitModelPreference(mode)?.modelId : getModeSpecificModel(mode);
      if (modeModel) {
        // Via _applyModelId, NOT a bare `this.modelId = ...`: a mode-specific
        // model can belong to a different provider than the session's, and
        // assigning the id alone would leave provider/baseURL/apiKey pointing at
        // the old one — the cross-wire class in _applyModelId's docstring.
        this._applyModelId(modeModel);
      }
      if (this.sessionStore && this.session) {
        this.sessionStore.setMode(this.session.id, mode);
        this.sessionStore.setModel(this.session.id, this.modelId);
        this.session = this.sessionStore.getRequiredSession(this.session.id);
      }
    }
  }

  setPlanContext(ctx: string | null): void {
    this.planContext = ctx;
    // Persist so that bare continuation phrases ("tiếp tục", "continue") after
    // interrupt or cross-process resume can re-hydrate the APPROVED PLAN section
    // instead of forgetting context and re-asking for details.
    if (this.session && ctx) {
      try {
        persistApprovedPlan(this.session.id, ctx);
      } catch {
        /* best-effort */
      }
    }
  }

  setSendTelegramFile(fn: ((filePath: string) => Promise<ToolResult>) | null): void {
    this.sendTelegramFile = fn;
  }

  hasApiKey(): boolean {
    return !!this.apiKey;
  }

  async refreshAuthentication(): Promise<void> {
    this._oauthInitDone = false;
    await this._initOAuthProvider();
  }

  setApiKey(apiKey: string, baseURL?: string): void {
    this.apiKey = apiKey;
    // Drop baseURL when it points at a DIFFERENT provider's default apiBase
    // (e.g. caller passed the legacy anthropic URL while providerId is
    // deepseek — without this we'd send deepseek requests to
    // api.anthropic.com or similar). User-supplied custom URLs that don't
    // match any known provider's apiBase are preserved as real overrides.
    const stale = isAnyProviderApiBase(baseURL) && baseURL !== apiBaseFor(this.providerId);
    const effectiveBaseURL = stale ? undefined : baseURL;
    this.baseURL = stale ? null : baseURL || null;
    this.provider = createProvider(this.providerId, apiKey, effectiveBaseURL, this.authMode);
  }

  setProviderAndKey(providerId: ProviderId, apiKey: string, baseURL?: string): void {
    if (this.executionRole === "orchestrator") this._applyModelId(selectOrchestratorModel(providerId).id);
    this.providerId = providerId;
    setProviderHint(this.providerId);
    this.setApiKey(apiKey, baseURL);
    if (this.sessionStore && this.session) this.sessionStore.setModel(this.session.id, this.modelId);
  }

  getProviderId(): ProviderId {
    return this.providerId;
  }

  /**
   * Expose the provider factory for external callers (e.g., /compact slash command,
   * sub-agent spawning) that need to make LLM calls outside the normal processMessage flow.
   * Throws if no provider is configured.
   */
  getProvider(): LegacyProvider {
    return this.requireProvider();
  }

  getCwd(): string {
    return this.bash.getCwd();
  }

  setCwd(dir: string): void {
    this.bash.setCwd(dir);
    this._pendingCwdNote = `(system: working directory has been changed to ${dir} — subsequent shell commands run from there; do NOT cd to that path again)`;
  }

  getMessages(): ReadonlyArray<ModelMessage> {
    return this.conversation.view();
  }

  /** @testonly Direct access to the conversation state; production code uses the Agent's methods. */
  getConversationForTest(): ConversationState {
    return this.conversation;
  }

  setMessages(messages: ModelMessage[]): void {
    this.conversation.replaceAll(messages);
    // Manual compaction (/compact) or /clear replaces the conversation; reset
    // the per-turn auto-compact latch so future tool loops can compact again.
    this._compactedThisTurn = false;
  }

  async listSchedules(): Promise<StoredSchedule[]> {
    return this.schedules.list();
  }

  async removeSchedule(id: string): Promise<string> {
    const removed = await this.schedules.remove(id);
    return removed ? `Removed schedule "${removed.name}".` : `Schedule "${id}" not found.`;
  }

  async getScheduleDaemonStatus(): Promise<ScheduleDaemonStatus> {
    return this.schedules.getDaemonStatus();
  }

  getContextStats(
    contextWindow: number,
    inFlightText = "",
  ): {
    contextWindow: number;
    usedTokens: number;
    remainingTokens: number;
    ratioUsed: number;
    ratioRemaining: number;
  } {
    const system = buildSystemPrompt(
      this.bash.getCwd(),
      this.mode,
      this.bash.getSandboxMode(),
      this.planContext,
      undefined,
      this.bash.getSandboxSettings(),
      this.providerId,
      undefined,
      { permissionMode: this.permissionMode, executionRole: this.executionRole },
    );
    const usedTokens = Math.min(
      contextWindow,
      estimateConversationTokens(system, this.conversation.view(), inFlightText),
    );
    const remainingTokens = Math.max(0, contextWindow - usedTokens);

    return {
      contextWindow,
      usedTokens,
      remainingTokens,
      ratioUsed: usedTokens / contextWindow,
      ratioRemaining: remainingTokens / contextWindow,
    };
  }

  async generateTitle(userMessage: string): Promise<string> {
    const provider = this.provider;
    if (!provider) {
      return "New session";
    }

    const generated = await genTitle(userMessage, this.modelId, this.getPromptCacheSessionId());
    this.recordUsage(generated.usage, "title", generated.modelId);
    if (this.sessionStore && this.session && !this.session.title && generated.title) {
      this.sessionStore.setTitle(this.session.id, generated.title);
      this.session = this.sessionStore.getRequiredSession(this.session.id);
    }
    return generated.title;
  }

  async askSideQuestion(question: string, signal?: AbortSignal): Promise<SideQuestionResult> {
    if (!this.provider) {
      return { response: "No API key configured." };
    }

    const contextParts: string[] = [];
    let charBudget = 2000;
    for (let i = this.conversation.length - 1; i >= 0 && charBudget > 0; i--) {
      const msg = this.conversation.view()[i];
      if (msg.role !== "user" && msg.role !== "assistant") continue;
      const text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content
                .filter((p: { type: string }) => p.type === "text")
                .map((p: { type: string; text?: string }) => p.text ?? "")
                .join("")
            : "";
      if (!text) continue;
      const snippet = text.length > 400 ? `${text.slice(0, 400)}…` : text;
      contextParts.unshift(`[${msg.role}]: ${snippet}`);
      charBudget -= snippet.length;
    }
    const conversationContext = contextParts.join("\n\n");

    const result = await runSideQuestion(question, this.modelId, conversationContext, signal);
    this.recordUsage(result.usage, "other");
    return result;
  }

  abort(): void {
    // Esc / Ctrl+C are the only callers: the user interrupted, so the /ideal autopilot yields.
    this.yieldIdealAutopilot("user_interrupt");
    this.abortController?.abort();
    this.emitSubagentStatus(null);
  }

  async cleanup(): Promise<void> {
    // Slow-path sidecar — write transcript to disk SYNCHRONOUSLY before
    // racing the async HTTP extract. Survives X-close + EE-offline.
    try {
      emitTranscriptToDisk(this.conversation.view(), this.getSessionId(), "cli-exit", this.bash.getCwd());
    } catch (err) {
      // fail-open: the HTTP extract below still runs.
      logger.warn("orchestrator", `cleanup: transcript sidecar write failed: ${(err as Error)?.message}`);
    }
    // Each step is bounded and logged by name (cleanup-steps.ts): /exit awaits
    // this before process.exit, so one never-settling step would otherwise
    // keep the CLI alive with nothing in the log.
    const cwd = this.bash.getCwd();
    await runCleanupSteps([
      ["bash", () => this.bash.cleanup()],
      ["lsp", () => shutdownWorkspaceLspManager(cwd)],
      ["ee-extract", () => extractSession(this.conversation.view(), cwd, "cli-exit", this.getSessionId())],
      // Tear down pooled MCP clients (client-pool.ts). They persist across turns
      // by design (no per-turn cold-spawn), so the only real teardown is here at
      // session end. Stdio children would die with the process anyway, but close
      // them gracefully on a clean exit.
      ["mcp", () => import("../mcp/client-pool.js").then((m) => m.closeAllMcpClients())],
    ]);
  }

  // Tool-loop cap handler — set by the UI (app.tsx) at startup. Invoked from
  // the message-processor streamText loop when stepCount reaches the current
  // cap. The UI surfaces an askcard ("Continue +50? / Stop and answer") and
  // resolves with the verdict. When unset, the loop stops gracefully — no
  // hard-throw, matches the user-friendly behaviour we promised.
  private _toolLoopCapHandler: ToolLoopCapAsk | null = null;

  setToolLoopCapHandler(fn: ToolLoopCapAsk | null): void {
    this._toolLoopCapHandler = fn;
  }

  /**
   * Extend the absolute hard-cap ceiling when the turn is being sustained by
   * AUTO-COMPACTION (a productive long task, not a runaway). Rationale: each
   * auto-compacted round resets context to O(N) input, so it is cheap — the
   * hard cap's cost-runaway purpose is already served by the compaction. We
   * grant `maxToolRounds/2` more headroom per compaction, bounded to at most
   * one extra auto-recover budget's worth above the ORIGINAL ceiling so a
   * genuinely wedged turn (which trips the pattern guard, not this path) can
   * never grow the cap without limit. Called from the tool-engine auto-recover
   * branch after a successful compaction.
   */
  extendHardCeilingForAutoCompaction(): void {
    const bump = Math.max(25, Math.floor(this.maxToolRounds / 2));
    const absoluteMax = this._initialHardMaxToolRounds + bump * getToolLimitAutoRecoverCap();
    this.hardMaxToolRounds = Math.min(this.hardMaxToolRounds + bump, absoluteMax);
  }

  // Safety-override handler — set by the UI (app.tsx) at startup. Invoked
  // from the message-processor tool-result pipeline when a safety block
  // (catastrophic, dangerous, git-safety, empty-bash) is detected. The UI
  // surfaces an askcard ("Allow once / Allow session / Block") and resolves
  // with the verdict. When unset, blocks pass through as normal errors.
  private _safetyOverrideHandler: ((block: SafetyOverrideAskInfo) => Promise<SafetyOverrideVerdict>) | null = null;

  setSafetyOverrideHandler(fn: ((block: SafetyOverrideAskInfo) => Promise<SafetyOverrideVerdict>) | null): void {
    this._safetyOverrideHandler = fn;
  }

  // ask_user handler — set by the UI (app.tsx). Invoked when the model calls the
  // `ask_user` tool: the UI surfaces an agent-authored card and resolves with the
  // human's answer string, which becomes the tool result. When unset (headless
  // without an answerer), the tool returns the dismissed sentinel so the agent
  // still continues from its own judgment.
  private _askUserHandler: ((info: AskUserAskInfo) => Promise<string>) | null = null;

  setAskUserHandler(fn: ((info: AskUserAskInfo) => Promise<string>) | null): void {
    this._askUserHandler = fn;
  }

  // Tool-approval handler — set by the UI. Invoked from INSIDE a must-confirm
  // tool's execute (safe mode: main's read_file/grep) and resolves "allow" or
  // "deny"; the turn waits and then continues with the real tool-result or a
  // denial result. Unset (headless) → "no-approver". The signal aborts when the
  // turn does, so the UI can withdraw a card nobody is waiting on any more. See
  // tool-approval.ts for why this replaced the SDK needsApproval + "[Payment
  // approved]" resume.
  private _toolApprovalHandler:
    | ((info: ToolApprovalAskInfo, signal?: AbortSignal) => Promise<"allow" | "deny">)
    | null = null;

  setToolApprovalHandler(
    fn: ((info: ToolApprovalAskInfo, signal?: AbortSignal) => Promise<"allow" | "deny">) | null,
  ): void {
    this._toolApprovalHandler = fn;
  }

  async clearHistory(): Promise<void> {
    // D-09: Extract messages accumulated since last clear BEFORE reset
    try {
      emitTranscriptToDisk(this.conversation.view(), this.getSessionId(), "cli-clear", this.bash.getCwd());
    } catch {
      /* fail-open */
    }
    await extractSession(this.conversation.view(), this.bash.getCwd(), "cli-clear", this.getSessionId()).catch(
      () => {},
    ); // D-05: redundant safety — extractSession already swallows
    this.startNewSession();
  }

  startNewSession(): SessionSnapshot | null {
    if (this.sessionStartHookFired) {
      const endInput: SessionEndHookInput = {
        hook_event_name: "SessionEnd",
        session_id: this.session?.id,
        cwd: this.bash.getCwd(),
      };
      this.fireHook(endInput).catch(this.hookFailed("SessionEnd"));
      this.sessionStartHookFired = false;
    }

    // Reset token counters, cost, and compaction state for the new session
    statusBarStore.setState({
      in_tokens: 0,
      out_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      session_usd: 0,
      spend_unknown: undefined,
      ctx_tokens: 0,
      compaction_summary: undefined,
    });
    // The new session has no prior or detached spend: its total is the run.
    if (this.ownsSessionCost) resetSessionCost();

    this._compactionStats = { count: 0, totalSaved: 0 };
    this._lastCompactionTokensAfter = null;
    this._pinnedSeqs.clear();
    // Reactive-escalation counter (see `shouldReactivelyEscalate` /
    // "Reactive escalation to sub-session" above) is scoped to ONE session's
    // prior turn, not the process. Without this reset, session
    // 697419024ec8 — a BRAND NEW session with no turn of its own yet —
    // logged `prevTurnToolChars: 621952`, the exact value left over from a
    // PRIOR session (1e9db4d68da0) that ran in the same long-lived Agent
    // instance, and reactively spawned a sub-session it never needed.
    this._lastTurnToolChars = 0;
    // Same leak shape, sibling field: the cold-first-turn ordinal (see its
    // field doc above) gates `coldFirstTurn: self._turnLoadOrdinal === 1` at
    // the top-level-tool-load report site — the code's own evidence for "is
    // this the session's first turn". Left unreset, a process serving several
    // sessions undercounts cold-first-turns for every session after the
    // first (ordinal keeps climbing from the PRIOR session instead of
    // restarting at 0).
    this._turnLoadOrdinal = 0;
    // Same shape again: both are explicitly SESSION-scoped accumulators (see
    // their field docs — "surfaced earlier in THIS session" / per-session EE
    // guidance) injected into every turn's prompt
    // ("[EE Session Guidance — avoid these patterns...]" in
    // message-processor.ts). Left unreset, a brand-new session's first turn
    // would see stale warning ids / guidance carried over from an unrelated
    // prior session in the same long-lived Agent instance.
    this._priorWarningIdsInSession.clear();
    this._sessionEEGuidance.clear();
    // Same shape again: CrossTurnDedup's own module doc says "One CrossTurnDedup
    // instance lives on the Orchestrator for the lifetime of the session", but
    // nothing enforced that — the cache, hit/stub counters, and turn ordinal all
    // survived a session boundary on this long-lived Agent instance. Left
    // unreset, a brand-new session's dedup stats (logged tagged with the NEW
    // session id in message-processor.ts) would carry hits/content from an
    // unrelated prior session, corrupting the per-session cost-leak attribution
    // the class exists to make falsifiable. ReadPathBudget documents the same
    // "per session" / "session-lifetime budget object" contract for the same
    // reason (re-read cap keyed by path) and had the identical gap.
    this._crossTurnDedup?.clear();
    this._readBudget?.clear();

    if (!this.sessionStore) {
      this.conversation.clear();
      return null;
    }

    this.sessionStore = new SessionStore(this.bash.getCwd());
    this.workspace = this.sessionStore.getWorkspace();
    // Collapse double startNewSession() calls into a single row. The current
    // session is REUSED (not orphaned with a fresh createSession) when it is
    // brand-new and empty — no persisted messages in memory AND no title.
    // Root cause of ~60% orphaned session rows (1187/1966): the /clear slash
    // path calls clearHistory() — which already starts a new session — and then
    // resetToNewSession(), which started ANOTHER. The first session never
    // received any work and was left title-less and empty. The first call here
    // still sees the prior conversation in `this.conversation` (non-empty → new
    // row, correct); the immediate second call sees the just-cleared empty
    // session and reuses it instead of creating a twin.
    const cur = this.session;
    if (cur && this.conversation.length === 0 && !cur.title) {
      this.conversation.clear();
      return this.getSessionSnapshot();
    }
    this.session = this.sessionStore.createSession(this.modelId, this.mode, this.bash.getCwd());
    this.conversation.clear();
    return this.getSessionSnapshot();
  }

  getSessionInfo(): SessionInfo | null {
    return this.session;
  }

  getSessionId(): string | null {
    return this.session?.id || null;
  }

  /** Session id, else the host-supplied seed (detached workers), for the OpenAI promptCacheKey. */
  getPromptCacheSessionId(): string | undefined {
    return this.session?.id ?? this.promptCacheSeed;
  }

  getSessionTitle(): string | null {
    return this.session?.title || null;
  }

  getCompactionStats(): { count: number; totalSaved: number } {
    return { ...this._compactionStats };
  }

  /**
   * Pin a user message by its sequence number. Pinned messages survive
   * compaction verbatim — re-injected as a system note after the summary.
   * Returns true if the message was found, is a user message, and got pinned.
   */
  pinMessageBySeq(seq: number): boolean {
    const idx = this.conversation.indexOfSeq(seq);
    if (idx < 0) return false;
    if (this.conversation.view()[idx]?.role !== "user") return false;
    this._pinnedSeqs.add(seq);
    return true;
  }

  /** Pin the most recent user message in the live conversation. Returns its seq, or null. */
  pinLastUserMessage(): number | null {
    const messages = this.conversation.view();
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role !== "user") continue;
      const seq = this.conversation.seqAt(i);
      if (typeof seq === "number") {
        this._pinnedSeqs.add(seq);
        return seq;
      }
    }
    return null;
  }

  unpinMessageBySeq(seq: number): boolean {
    return this._pinnedSeqs.delete(seq);
  }

  getPinnedSeqs(): number[] {
    return [...this._pinnedSeqs].sort((a, b) => a - b);
  }

  getChatEntries(): ChatEntry[] {
    if (!this.session) return [];
    return buildChatEntries(this.session.id);
  }

  /**
   * The session tree this TUI currently hosts: the root conversation plus every
   * rotation / sub-agent descendant, with per-session metadata. Content from
   * these sessions is already merged into the transcript on resume; this exposes
   * WHICH sessions produced it so the rail can show the multi-session structure.
   */
  getSessionTree(): import("../storage/transcript.js").SessionChainNode[] {
    if (!this.session) return [];
    try {
      return getSessionChainInfos(this.session.id);
    } catch (err) {
      logger.error("orchestrator", "getSessionTree failed", { message: (err as Error)?.message });
      return [];
    }
  }

  getLastTodoSnapshot(): TaskListSnapshot | null {
    if (!this.session) return null;

    // The FLOW checklist is parsed out of `.planning/PLAN.md` — a file owned by
    // the CWD, not by this conversation. Restoring it unconditionally pinned a
    // stale plan onto any resumed session opened in a repo that had ever run
    // FLOW, including chats that never wrote a single todo. Only this session's
    // own FLOW tool calls make that plan its checklist.
    try {
      if (sessionUsedFlowWorkflow(this.session.id)) {
        const { getTaskListSnapshotFromFlow } = require("../workflow/phase-sync.js");
        const flowSnap = getTaskListSnapshotFromFlow(this.bash?.getCwd() ?? process.cwd());
        if (flowSnap) return flowSnap;
      }
    } catch (err) {
      // Fail-open to the legacy todo_write args below — but say why, otherwise
      // a missing checklist looks like "the todos were lost".
      logger.error("orchestrator", "FLOW task-list restore failed; falling back to todo_write", {
        sessionId: this.session.id,
        message: (err as Error)?.message,
      });
    }

    const argsJson = getLastTodoWriteArgs(this.session.id);
    if (!argsJson) return null;
    return snapshotFromTodoWriteArgs(argsJson);
  }

  getSessionSnapshot(): SessionSnapshot | null {
    if (!this.session || !this.workspace) return null;
    return {
      workspace: this.workspace,
      session: this.session,
      messages: loadSessionChainTranscriptState(this.session.id).messages,
      entries: buildChatEntries(this.session.id),
      totalTokens: getSessionTotalTokens(this.session.id),
    };
  }

  onSubagentStatus(listener: (status: SubagentStatus | null) => void): () => void {
    this.subagentStatusListeners.add(listener);
    return () => {
      this.subagentStatusListeners.delete(listener);
    };
  }

  private emitSubagentStatus(status: SubagentStatus | null): void {
    for (const listener of this.subagentStatusListeners) {
      listener(status);
    }
  }

  private discardAbortedTurn(userMessage: ModelMessage): void {
    const idx = this.conversation.lastIndexOf(userMessage);
    if (idx >= 0) {
      // Keep the user message but add a stub assistant response so the
      // conversation remains valid for follow-up messages after ESC.
      const messages = this.conversation.view();
      const alreadyHasResponse = idx < messages.length - 1 && messages[idx + 1]?.role === "assistant";
      if (!alreadyHasResponse) {
        this.conversation.insertAt(idx + 1, { role: "assistant", content: "[Interrupted]" }, null);
      }
    }
  }

  private recordUsage(
    usage?: {
      totalTokens?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
    },
    source: UsageSource = "message",
    model = this.modelId,
    /**
     * Phase O1 — the providerOptions shape of the call that produced THIS event,
     * threaded explicitly per call. Multi-step turns emit one event per step and
     * a `task` sub-agent can run mid-turn, so a single mutable
     * `_lastProviderOptionsShape` corrupted later events (the clear nulled it
     * after step 1; an interleaved task overwrote it). When omitted (title /
     * other one-shot calls that set no shape), fall back to the mutable field,
     * which is cleared after each message event so they record null, not stale.
     */
    providerOptionsShape?: string | null,
  ): void {
    if (!usage) return;
    if (this.session) {
      const pilActive = source === "message" ? this._pilActive : false;
      const enrichmentDelta = source === "message" ? this._pilEnrichmentDelta : 0;
      // Attribute usage to the most recent persisted message — this lets
      // per-prompt cost analysis work (was null hardcoded → impossible).
      const lastSeq = lastPersistedSeq(this.conversation.seqs());
      // Phase O1 — providerOptions shape (types only, no values) attached
      // to every usage event so post-mortem can answer "what provider
      // options did this billed call carry?". Prefer the explicitly-threaded
      // shape (correct per-event, immune to the clear + task interleaving);
      // fall back to the mutable field only when the caller passed nothing
      // (title / other), which is cleared below so they record null, not stale.
      const resolvedShape = providerOptionsShape !== undefined ? providerOptionsShape : this._lastProviderOptionsShape;
      recordUsageEvent(this.session.id, source, model, usage, lastSeq, pilActive, enrichmentDelta, resolvedShape);
      if (source === "message") {
        this._pilActive = false;
        this._pilEnrichmentDelta = 0;
        this._lastProviderOptionsShape = null;
      }
    }
    // Phase D — surfaced for harness E2E verification. Mirror the recorded usage
    // event onto the agent-mode sidechannel so spec processes can assert on
    // cacheReadTokens / cacheCreationTokens normalization without poking at the
    // child's sqlite. Best-effort, only fires when agent-mode runtime is set.
    try {
      const rt = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
        | { emitEvent?: (e: unknown) => void }
        | undefined;
      if (rt?.emitEvent) {
        const lastSeqForEvent = this.session ? lastPersistedSeq(this.conversation.seqs()) : null;
        rt.emitEvent({
          t: "event",
          kind: "usage",
          source,
          model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          messageSeq: lastSeqForEvent,
        });
      }
    } catch (err) {
      // best-effort: do not let sidechannel failures interrupt usage recording
      logger.debug("orchestrator", "recordUsage: agent-mode usage sidechannel emit failed", {
        source,
        model,
        error: (err as Error)?.message,
      });
    }
    if (source === "message") this.observeCacheBreak(usage, model);
    // Update status bar token counters + provider/model + cache metrics + cost
    const prev = statusBarStore.getState();
    const info = getModelInfo(model);
    const totalInput = usage.inputTokens ?? 0;
    const cacheRead = usage.cacheReadTokens ?? 0;
    const cacheCreate = usage.cacheCreationTokens ?? 0;
    const output = usage.outputTokens ?? 0;
    const priceIn = info?.inputPrice ?? 0;
    const priceCached = info?.cachedInputPrice ?? priceIn * 0.1;
    const priceOut = info?.outputPrice ?? 0;
    // API inputTokens includes cacheRead — subtract to get non-cached portion
    const nonCachedInput = Math.max(0, totalInput - cacheRead - cacheCreate);
    const turnCostMicros =
      nonCachedInput * priceIn + cacheRead * priceCached + cacheCreate * priceIn + output * priceOut;
    // F5 — ctx_tokens reflects the CURRENT call's input size (≈ context
    // window usage), not cumulative. Lets the user see "how full is my
    // window" instead of "how much have I billed in total this session".
    // Pair with context-fill % derived from model contextWindow.
    const ctxWindow = info?.contextWindow ?? 0;
    const ctxPct = ctxWindow > 0 ? Math.min(100, Math.round((totalInput / ctxWindow) * 100)) : undefined;
    const unpriced = hasUnknownPrice(info);
    noticeFirstUnpricedSpend(prev.spend_unknown, unpriced, model);
    statusBarStore.setState({
      in_tokens: prev.in_tokens + totalInput,
      out_tokens: prev.out_tokens + output,
      cache_read_tokens: (prev.cache_read_tokens ?? 0) + cacheRead,
      cache_creation_tokens: (prev.cache_creation_tokens ?? 0) + cacheCreate,
      ...addRunSpend(prev, turnCostMicros / 1_000_000, this.ownsSessionCost, unpriced),
      provider: this.providerId,
      // Auxiliary usage is billed to its actual model, but does not replace
      // the owning orchestrator shown in the TUI.
      model: this.executionRole === "orchestrator" ? this.modelId : model,
      ctx_tokens: totalInput,
      ctx_pct: ctxPct,
    });

    // Compaction owns its cost-log row: compactForContext appends exactly one
    // per billed summary call (callsite orchestrator.compaction, or
    // orchestrator.compaction.rejected for a rejected-but-billed summary) with
    // the summarizing model's own provider, iteration and duration. Writing a
    // second row here double-counted every compaction in `usage report --by
    // callsite` (186 rows for 93 compactions, 2026-11-02..04) and stamped it
    // with the session's provider rather than the summarizer's.
    if (source === "compaction") return;

    // Append to cost-log JSONL so `usage report --by callsite` can surface
    // where orchestrator/task/title traffic is actually spending.
    // Best-effort: failures inside appendCostLog are swallowed (see cost-log.ts).
    const breakdown = source === "message" ? (this._lastPromptBreakdown ?? undefined) : undefined;
    // Sanitize actualInputTokens for providers that return
    // implausibly low prompt_tokens (e.g. 10) regardless of prompt size.
    const estIn = breakdown
      ? Math.ceil(((breakdown.systemChars ?? 0) + (breakdown.messagesChars ?? 0) + (breakdown.toolsChars ?? 0)) / 4)
      : 0;
    const actualInput = sanitizeInputTokens(totalInput, estIn);
    appendCostLog({
      ts: Date.now(),
      provider: this.providerId,
      model,
      estimatedUsd: turnCostMicros / 1_000_000,
      callsite: `orchestrator.${source}`,
      phase: source,
      actualInputTokens: actualInput,
      actualOutputTokens: output,
      cachedInputTokens: cacheRead,
      systemChars: breakdown?.systemChars,
      promptChars: breakdown?.messagesChars,
      breakdown,
    }).catch((err: unknown) => {
      logger.warn("orchestrator", "recordUsage: cost-log append failed", {
        source,
        model,
        error: (err as Error)?.message,
      });
    });
    // Don't clear breakdown — onStepFinish fires recordUsage per step within
    // the same streamText call, and they all share the same prompt structure.
    // It is overwritten on the next streamText setup, which is the right scope.
  }

  /** Scope of the cache-break tracker: the active session, or the session-less worker loop. */
  private cacheBreakScope(): string {
    return this.session?.id ?? "detached";
  }

  /**
   * The next top-level call follows a deliberate history rewrite (post-turn
   * compaction or an in-stream compaction step): its cache miss is expected.
   */
  noteCacheCompaction(): void {
    this._cacheBreaks.noteCompaction(this.cacheBreakScope());
  }

  /**
   * Judge this top-level call against the previous one in the same loop
   * (armed per CacheBreakTracker: catalog cache pricing, else a first read > 0). A
   * main session logs `cache_break` to interaction_logs; a detached worker
   * (no session) appends a zero-spend cost-log row, which carries the
   * parentSessionId/delegationId attribution tags of its process.
   */
  private observeCacheBreak(usage: { inputTokens?: number; cacheReadTokens?: number }, model: string): void {
    if (!isCacheBreakDetectorEnabled()) return;
    const inputTokens = usage.inputTokens ?? 0;
    if (inputTokens <= 0) return;
    const result = this._cacheBreaks.observe(this.cacheBreakScope(), {
      inputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      model,
      // Catalog prices cached input → the model caches: arm from call 1.
      cachePriced: typeof getModelInfo(model)?.cachedInputPrice === "number",
    });
    if (!result?.broken) return;
    const data = {
      missedTokens: result.missedTokens,
      prevInputTokens: result.prevInputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
    };
    if (this.session) {
      logInteraction(this.session.id, "cache_break", { model, inputTokens, data });
      return;
    }
    appendCostLog({
      ts: Date.now(),
      provider: this.providerId,
      model,
      estimatedUsd: 0,
      callsite: CACHE_BREAK_CALLSITE,
      phase: "cache_break",
      cacheBreakMissedTokens: result.missedTokens,
    }).catch((err: unknown) => {
      logger.warn("orchestrator", "cache-break: cost-log append failed", {
        model,
        missedTokens: result.missedTokens,
        error: (err as Error)?.message,
      });
    });
  }

  async consumeBackgroundNotifications(): Promise<string[]> {
    // The manager's owner remains main while this Agent temporarily executes
    // a child. Leave notifications unclaimed until main's context is restored.
    if (this._helperParentSessionId && this.session?.id !== this._helperParentSessionId) return [];
    // Runs on every pre-stream turn and idle TUI tick, in main context only —
    // and before notices are appended, so both reflect the same registry read.
    await this.restoreDelegationLedgerIfPending();
    try {
      const persistNotification = (notification: { message: string; messageId?: string }) => {
        if (notification.messageId && !this.session)
          throw new Error("Worker message delivery requires a durable owner transcript; message remains pending.");
        const completionKey = delegationNoticeIdentity(notification.message);
        const matches = (m: { role: string; content: unknown }) =>
          m.role === "system" &&
          typeof m.content === "string" &&
          (notification.messageId
            ? m.content.includes(`[worker-message:${notification.messageId}]`)
            : completionKey
              ? delegationNoticeIdentity(m.content) === completionKey
              : m.content === notification.message);
        const existing = this.conversation.view().findIndex(matches);
        let seq: number | null = null;
        if (this.session) {
          // The process can stop after SQLite commits but before the job claim
          // commits. Reuse that durable message on retry instead of duplicating it.
          const persisted = loadRawTranscript(this.session.id).some(matches);
          if (!persisted) seq = appendSystemMessage(this.session.id, notification.message);
        }
        const existingMessage = existing < 0 ? undefined : this.conversation.view()[existing];
        if (existing < 0) {
          this.conversation.append({ role: "system", content: notification.message }, seq);
        } else if (
          completionKey &&
          typeof existingMessage?.content === "string" &&
          existingMessage.content.includes(HOST_COMPACTION_STUB_PREFIX) &&
          !notification.message.includes(HOST_COMPACTION_STUB_PREFIX)
        ) {
          // No new row (seq null): the stub keeps its seq, as before.
          this.conversation.replaceAt(existing, { role: "system", content: notification.message }, seq ?? undefined);
        }
      };
      const delegationNotices = await this.delegations.consumeNotifications(persistNotification);
      // A finished detached job's spend is in the cost log once its notice is
      // here: re-read the session's detached total (off this turn's path).
      if (this.ownsSessionCost && delegationNotices.length > 0 && this.session) {
        const sessionId = this.session.id;
        deferSessionCost(() => refreshDetachedSpend(sessionId));
      }
      const { getSelfVerifyJobManager } = await import("../mcp/self-verify-runner.js");
      const processNotices = [
        ...(await this.bash.consumeExitNotifications()),
        ...getSelfVerifyJobManager().consumeCompletionNotices(),
      ].map((message) => ({ message }));
      const notifications = [...delegationNotices, ...processNotices];
      for (const notification of notifications) {
        if (!("id" in notification)) persistNotification(notification);
        // A worker result the host flagged (unsupported test/build claim, ungrounded
        // count / file:line) is shown to the user, not only to the orchestrator.
        surfaceWorkerGrounding(notification.message);

        const notifInput: NotificationHookInput = {
          hook_event_name: "Notification",
          message: notification.message,
          session_id: this.session?.id,
          cwd: this.bash.getCwd(),
        };
        this.fireHook(notifInput).catch((err) => {
          logger.warn("orchestrator", "Background notification hook failed", { error: String(err) });
        });
      }
      // The TUI displays these strings. The wake prompt references the full
      // versioned notices already persisted in the transcript above.
      // A worker the user stopped with /ideal abort is in the transcript too (the
      // model learns it was cancelled) but must not WAKE the model: the wake
      // prompt says "continue the task that was waiting on it", i.e. resume the
      // run the user just aborted. Measured: without this, /ideal abort was
      // followed by a 3-call wake turn (tests/harness/ideal-local-subcommands.spec.ts).
      const surfaced = notifications.filter((notification) => {
        const id = "id" in notification && typeof notification.id === "string" ? notification.id : null;
        if (id === null || !this.abortedIdealJobIds.has(id)) return true;
        this.abortedIdealJobIds.delete(id);
        return false;
      });
      return surfaced.map((notification) => withoutInlineResults(notification.message));
    } catch (err) {
      logger.error("orchestrator", "Background notification delivery failed", {
        sessionId: this.session?.id,
        error: String(err),
      });
      return [];
    }
  }

  /**
   * Live state of every background job (delegations + backgrounded shells),
   * for the UI's Agents rail and /jobs view. A spawning tool's result only
   * says the job STARTED; this is where its real state lives.
   */
  async getBackgroundJobSnapshot(): Promise<BackgroundJobSnapshot> {
    // The TUI polls this every 2s with no in-flight guard. One call can block for
    // many seconds (each job lock that never frees costs a ~10.5s withFileLock
    // timeout, and withFileLock queues same-path callers in-process), so
    // un-coalesced polls pile up, each retaining its parsed job records. Measured
    // by .tmp-repro: 75 calls in flight and heap +100MB after 180s. Callers share
    // the one pending read; the next tick after it settles starts a fresh one.
    if (!this._backgroundSnapshotInFlight) {
      const pending = this.readBackgroundJobSnapshot().finally(() => {
        if (this._backgroundSnapshotInFlight === pending) this._backgroundSnapshotInFlight = null;
      });
      this._backgroundSnapshotInFlight = pending;
    }
    return this._backgroundSnapshotInFlight;
  }

  private _backgroundSnapshotInFlight: Promise<BackgroundJobSnapshot> | null = null;

  private async readBackgroundJobSnapshot(): Promise<BackgroundJobSnapshot> {
    const delegations: BackgroundJobSnapshot["delegations"] = {};
    try {
      for (const d of await this.delegations.list()) {
        delegations[d.id] = {
          state: d.status === "running" ? "running" : d.status === "complete" ? "done" : "failed",
          ...(d.status === "running" ? {} : { summary: d.summary }),
        };
      }
    } catch (err) {
      logger.warn("orchestrator", "Background delegation snapshot failed", { error: String(err) });
    }
    return {
      delegations,
      workerApprovals: await this.delegations.pollApprovals(),
      processes: this.bash.getBackgroundProcessStates(),
      processesSince: this.bash.createdAt,
    };
  }

  /** Host UI lifecycle and decisions; never registered as model-callable tools. */
  setWorkerApprovalController(active: boolean): void {
    this.delegations.setApprovalController(active);
  }
  respondToWorkerApproval(
    request: import("./worker-approval.js").WorkerApprovalView,
    approved: boolean,
  ): Promise<void> {
    return this.delegations.decideApproval(request, approved);
  }

  /**
   * The session's open `/ideal` run. Read from saved history on every call, not
   * cached: the record then follows the session across restart/resume, and a
   * `/new` session in the same process starts with none. Throws when the
   * session store cannot be read.
   */
  private readIdealRun(): IdealCoordinationRun | null {
    return this.session ? getLastIdealRun(this.session.id) : this.unsavedIdealRun;
  }

  /** Record (or, with null, close) the run. Returns false when it could not be saved. */
  private writeIdealRun(run: IdealCoordinationRun | null): boolean {
    if (!this.session) {
      this.unsavedIdealRun = run;
      return true;
    }
    return persistIdealRun(this.session.id, run);
  }

  /** Delegations of `run`, oldest first. */
  private async idealRunJobs(run: IdealCoordinationRun): Promise<IdealJob[]> {
    try {
      return jobsOfIdealRun(run, await this.delegations.ledgerSnapshot());
    } catch (err) {
      logger.warn("orchestrator", "/ideal: delegation ledger unreadable", { error: String(err) });
      throw err;
    }
  }

  /**
   * Host autopilot of the open `/ideal` run: after a turn ends with the root goal
   * still open, the UI asks `idealAutopilotAfterTurn` what to do and starts the
   * next turn itself (ideal-autopilot.ts has the stop conditions).
   */
  private get idealAutopilot(): IdealAutopilotHost {
    this._idealAutopilot ??= new IdealAutopilotHost({
      cwd: () => this.bash.getCwd(),
      sessionId: () => this.session?.id,
      readRun: () => this.readIdealRun(),
      writeRun: (run) => this.writeIdealRun(run),
      jobs: (run) => this.idealRunJobs(run),
      rootCompletion: () => this.idealRootCompletion(),
      collectSignals,
      spentSince,
      config: () => resolveAutopilotConfig(process.env, loadUserSettings().idealAutopilot),
      autoWake: () => isBackgroundAutoWakeEnabled(),
      emit: (event) => {
        try {
          (
            globalThis as Record<string, unknown> as { __muonroiAgentRuntime?: { emitEvent: (e: unknown) => void } }
          ).__muonroiAgentRuntime?.emitEvent(event);
        } catch (err) {
          logger.warn("orchestrator", "/ideal autopilot: LiveEvent emit failed", {
            kind: String(event.kind),
            error: String(err),
          });
        }
      },
      now: () => new Date(),
      log: {
        info: (msg, ctx) => logger.info("orchestrator", msg, ctx),
        warn: (msg, ctx) => logger.warn("orchestrator", msg, ctx),
        error: (msg, ctx) => logger.error("orchestrator", msg, ctx),
      },
    });
    return this._idealAutopilot;
  }

  /**
   * Whether the pinned root goal is complete: `root_status=complete` on the
   * working ledger and, when this session owns a native FLOW plan, a recorded
   * `flow_verify` pass — the same two facts the ledger's own completion gate
   * required when the claim was accepted (working-context.ts).
   */
  private async idealRootCompletion(): Promise<{
    complete: boolean;
    verification: string | null;
    openItems: number;
    deliverableRefusals: string[];
  }> {
    const sessionId = this.session?.id;
    if (!sessionId) return { complete: false, verification: null, openItems: 0, deliverableRefusals: [] };
    const [{ WorkingContext }, { ownedCompletionScope }] = await Promise.all([
      import("./working-context.js"),
      import("./completion-scope.js"),
    ]);
    const cwd = this.bash.getCwd();
    const ledger = new WorkingContext(sessionId, cwd, this.conversation.view()).snapshot();
    const facts = ownedCompletionScope(cwd, sessionId, "orchestrator", false);
    const verification = facts?.implementationVerification ?? null;
    const rootClosed = ledger.root_goal.trim() !== "" && ledger.root_status === "complete";
    // A closed ledger is not enough: the deliverable itself (commits, tracked files) is measured from git.
    const deliverableRefusals = rootClosed ? ((await this.deliverableReport())?.refusals ?? []) : [];
    return {
      complete:
        rootClosed && (verification === null || verification === "recorded_pass") && !deliverableRefusals.length,
      verification,
      openItems: ledger.root_status === "open" ? ledger.open_items.filter((i) => i.trim()).length : 0,
      deliverableRefusals,
    };
  }

  /**
   * Host-measured facts about the run's deliverable (commits since the run's base, untracked/ignored
   * files the workers wrote, a source-vs-output fidelity probe for conversion goals) and the refusals
   * that follow. Null when nothing can be measured or the session has no goal text yet. Never throws:
   * a measurement failure is logged and the gate stays open rather than blocking on a broken probe.
   */
  async deliverableReport(): Promise<DeliverableReport | null> {
    try {
      const sessionId = this.session?.id;
      if (!sessionId) return null;
      const { WorkingContext } = await import("./working-context.js");
      const cwd = this.bash.getCwd();
      let run: IdealCoordinationRun | null = null;
      try {
        run = this.readIdealRun();
      } catch (err) {
        logger.warn("orchestrator", "deliverable gate: /ideal run record unreadable", { error: String(err) });
      }
      const ledger = new WorkingContext(sessionId, cwd, this.conversation.view()).snapshot();
      const goalTexts = [run?.goal, ledger.root_goal, ...ledger.constraints, ...ledger.open_items].filter(
        (t): t is string => typeof t === "string" && t.trim() !== "",
      );
      if (!goalTexts.length) return null;
      const sinceIso = run?.startedAt ?? this.session?.createdAt?.toISOString() ?? null;
      return collectDeliverableReport({
        cwd,
        goalTexts,
        baseCommit: run?.baseCommit ?? null,
        sinceIso,
        writtenPaths: await this.delegations.writtenPaths(sinceIso),
      });
    } catch (err) {
      logger.warn("orchestrator", "deliverable gate: measurement failed; not refusing on it", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * A turn of the run ended. Returns what the host does next (`continue` carries
   * the prompt and transcript label for the next turn). `none` for any session
   * without an armed autopilot, so the UI can call this after every turn.
   */
  async idealAutopilotAfterTurn(turn: TurnEnd): Promise<AutopilotDecision> {
    if (this.executionRole !== "orchestrator") return { action: "none" };
    return this.idealAutopilot.afterTurn(turn);
  }

  /** True while the host would start another `/ideal` turn by itself. */
  isIdealAutopilotRunning(): boolean {
    return this.executionRole === "orchestrator" && this.idealAutopilot.isRunning();
  }

  /** The user acted (Esc, a typed message): the autopilot yields. No-op when none is running. */
  yieldIdealAutopilot(reason: "user_message" | "user_interrupt"): void {
    if (this.executionRole === "orchestrator") this.idealAutopilot.yieldTo(reason);
  }

  /** `/ideal status` for the orchestrator role: host state only, no model call. */
  async renderIdealCoordinationStatus(): Promise<string> {
    const { readState } = await import("../workflow/workflow-engine.js");
    const cwd = this.bash.getCwd();
    let flow = { phase: null as string | null, depth: null as string | null, planVerified: false, exists: false };
    try {
      const state = readState(cwd);
      flow = { phase: state.phase, depth: state.depth, planVerified: state.planVerified, exists: state.raw !== "" };
    } catch (err) {
      logger.warn("orchestrator", "/ideal status: FLOW state unreadable", { cwd, error: String(err) });
    }
    let run: IdealCoordinationRun | null;
    try {
      run = this.readIdealRun();
    } catch (err) {
      return `/ideal status: cannot read the run record: ${err instanceof Error ? err.message : String(err)}\n`;
    }
    let jobs: IdealJob[] = [];
    if (run) {
      try {
        jobs = await this.idealRunJobs(run);
      } catch (err) {
        return `/ideal status: cannot read the worker ledger: ${err instanceof Error ? err.message : String(err)}\n`;
      }
    }
    const now = new Date();
    return formatIdealStatus({
      run,
      jobs,
      flow,
      now,
      autopilotLine: run ? this.idealAutopilot.statusLine(run, now) : null,
    });
  }

  /**
   * `/ideal abort` for the orchestrator role: kill every still-running worker
   * the run launched (the same kill path as the /jobs view) and close the run,
   * so a later status no longer reports it. No model call.
   */
  async abortIdealCoordination(): Promise<string> {
    let run: IdealCoordinationRun | null;
    try {
      run = this.readIdealRun();
    } catch (err) {
      return `/ideal abort: cannot read the run record, nothing was stopped: ${err instanceof Error ? err.message : String(err)}\n`;
    }
    if (!run) return formatIdealAbort({ run: null, outcomes: [], finished: 0 });
    // First, so no continuation can start while the workers are being stopped.
    this.idealAutopilot.yieldTo("user_abort");
    let jobs: IdealJob[];
    try {
      jobs = await this.idealRunJobs(run);
    } catch (err) {
      return `/ideal abort: cannot read the worker ledger, nothing was stopped: ${err instanceof Error ? err.message : String(err)}\n`;
    }
    const running = jobs.filter((job) => job.status === "running");
    const outcomes: IdealKillOutcome[] = [];
    for (const job of running) {
      // Registered BEFORE the kill: a notification poll already in flight can
      // claim the cancellation the moment the record is written.
      this.abortedIdealJobIds.add(job.id);
      const result = await this.killDelegation(job.id);
      if (!result.success) {
        this.abortedIdealJobIds.delete(job.id);
        logger.warn("orchestrator", "/ideal abort: worker did not stop", { id: job.id, output: result.output });
      }
      outcomes.push({ id: job.id, success: result.success, output: result.output ?? result.error ?? "" });
    }
    const closed = this.writeIdealRun(null);
    logger.info("orchestrator", "/ideal abort: run closed", {
      goal: run.goal,
      closed,
      stopped: outcomes.filter((o) => o.success).length,
      failed: outcomes.filter((o) => !o.success).length,
    });
    const text = formatIdealAbort({ run, outcomes, finished: jobs.length - running.length });
    return closed ? text : `${text}Warning: the run record could not be closed; /ideal status may still list it.\n`;
  }

  /** Stop a background job from the /jobs view: a delegation id or a shell process id. */
  async stopBackgroundJob(job: { delegationId?: string; processId?: number }): Promise<ToolResult> {
    if (job.delegationId) return this.killDelegation(job.delegationId);
    if (job.processId !== undefined) return this.bash.stopProcess(job.processId);
    return { success: false, output: "No background job given." };
  }

  private getBatchClientOptions(signal?: AbortSignal): BatchClientOptions {
    if (!this.apiKey) {
      throw new Error("API key required. Add an API key to continue.");
    }

    return {
      apiKey: this.apiKey,
      baseURL: this.baseURL ?? undefined,
      signal,
    };
  }

  private async executeBatchToolCall(
    tools: ToolSet,
    toolCall: ToolCall,
    messages: ModelMessage[],
    signal?: AbortSignal,
  ): Promise<{ input: unknown; result: ToolResult }> {
    const tool = tools[toolCall.function.name];
    if (!tool || tool.type === "provider" || typeof tool.execute !== "function") {
      return {
        input: parseToolArgumentsOrRaw(toolCall.function.arguments),
        result: {
          success: false,
          output: `Tool "${toolCall.function.name}" is unavailable in batch mode.`,
        },
      };
    }

    let parsedInput: unknown;
    try {
      parsedInput = toolCall.function.arguments.trim() ? JSON.parse(toolCall.function.arguments) : {};
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        input: toolCall.function.arguments,
        result: {
          success: false,
          output: `Tool "${toolCall.function.name}" received invalid JSON arguments: ${message}`,
        },
      };
    }

    try {
      const output = await tool.execute(parsedInput as never, {
        toolCallId: toolCall.id,
        messages,
        abortSignal: signal,
      });
      return {
        input: parsedInput,
        result: toToolResult(output, toolCall.function.name),
      };
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        input: parsedInput,
        result: {
          success: false,
          output: `Tool "${toolCall.function.name}" failed: ${message}`,
        },
      };
    }
  }

  private async runTaskRequestBatch(args: {
    request: TaskRequest;
    childMessages: ModelMessage[];
    childSystem: string;
    childRuntime: ReturnType<typeof resolveModelRuntime>;
    childTools: ToolSet;
    maxSteps: number;
    initialDetail: string;
    subAgentCapState: SubAgentCapState;
    onActivity?: (detail: string) => void;
    signal?: AbortSignal;
  }): Promise<ToolResult> {
    const {
      request,
      childMessages,
      childSystem,
      childRuntime,
      childTools,
      maxSteps,
      initialDetail,
      subAgentCapState,
      onActivity,
      signal,
    } = args;

    const childCaps = getProviderCapabilities(requireRuntimeProvider(childRuntime));
    if (childCaps.usesResponsesAPI(childRuntime.modelInfo)) {
      throw new Error("Batch mode currently supports chat-completions models only.");
    }

    const batchTools = !childCaps.supportsClientTools(childRuntime.modelInfo)
      ? []
      : await toolSetToBatchTools(childTools);
    const workerProvider = requireRuntimeProvider(childRuntime);
    const workerClientOptions =
      workerProvider === this.providerId
        ? this.getBatchClientOptions(signal)
        : {
            apiKey: await loadKeyForProvider(workerProvider),
            baseURL: loadUserSettings().providers?.[workerProvider]?.baseURL ?? apiBaseFor(workerProvider),
            signal,
          };
    const batch = await createBatch({
      ...workerClientOptions,
      name: buildBatchName(`task-${request.agent}`, request.description),
    });

    const turnMessages: ModelMessage[] = [];
    const totalUsage: ProcessMessageUsage = {};
    let assistantText = "";
    let lastActivity = initialDetail;

    // Phase B3 parity: the streamText sub-agent path compacts older tool
    // results in prepareStep, but this batch path historically concatenated
    // `[...childMessages, ...turnMessages]` unbounded every round — on a long
    // batch loop the re-sent history balloons exactly like the stream path did
    // before B3. Apply the same compactor here (round >= 1, mirroring the
    // stream path's `stepNumber >= 1` gate). High-value results stay verbatim.
    const batchChildCtxWindow = childRuntime.modelInfo?.contextWindow ?? 0;
    const batchCompactThreshold = getSubAgentCompactThresholdChars(batchChildCtxWindow);
    const batchCompactKeepLast = getSubAgentCompactKeepLast();
    const batchIsReasoningModel = childRuntime.modelInfo?.reasoning === true;
    // `maxSteps` is Infinity only inside an `/ideal` run (no limits, user decision;
    // see StreamRunner.setup). Such a loop ends when the model stops calling tools,
    // or when consecutive rounds only repeat calls it already made with the same
    // results (no-progress-guard.ts).
    const batchNoProgress = Number.isFinite(maxSteps) ? null : createNoProgressGuard();
    const batchRounds: unknown[] = [];
    for (let round = 0; round < maxSteps; round++) {
      const batchRequestId = `task-${Date.now()}-${round + 1}`;
      const roundMessages =
        round < 1
          ? [...childMessages, ...turnMessages]
          : compactSubAgentMessages([...childMessages, ...turnMessages], {
              thresholdChars: batchCompactThreshold,
              keepLastTurns: batchCompactKeepLast,
              contextWindowTokens: batchChildCtxWindow,
              contextFillRatio: batchIsReasoningModel ? 0.3 : undefined,
              stripOldReasoning: batchIsReasoningModel,
              // Keep both dedup ledgers honest: anything elided here left the
              // model's view, so no pointer from either layer may name it any more.
              onElide: (ids) => {
                noteElidedForCap(subAgentCapState, ids);
                this._crossTurnDedup?.noteElided(ids);
              },
            });
      await addBatchRequests({
        ...workerClientOptions,
        batchId: batch.batch_id,
        batchRequests: [
          {
            batch_request_id: batchRequestId,
            batch_request: {
              chat_get_completion: buildBatchChatCompletionRequest({
                modelId: childRuntime.modelId,
                system: childSystem,
                messages: roundMessages,
                temperature: childRuntime.modelInfo?.fixedTemperature ?? (request.agent === "explore" ? 0.2 : 0.5),
                // shouldDropParam, not acceptsParam alone — the OAuth registry
                // veto (`unsupportedParams`) is invisible to the catalog check
                // and 400s on ChatGPT Codex. See compaction.ts.
                maxOutputTokens: shouldDropParam(childRuntime, "maxOutputTokens")
                  ? undefined
                  : Math.min(this.maxTokens, 8_192),
                reasoningEffort: childRuntime.reasoningEffort,
                tools: batchTools,
              }),
            },
          },
        ],
      });

      const result = await pollBatchRequestResult({
        ...workerClientOptions,
        batchId: batch.batch_id,
        batchRequestId,
      });
      const response = getBatchChatCompletion(result);
      accumulateUsage(totalUsage, getBatchUsage(response));

      const choice = response.choices[0];
      if (!choice) {
        throw new Error("Batch response did not contain any choices.");
      }
      const content = choice?.message.content ?? "";
      if (content) {
        assistantText += content;
      }

      const requestMessages = [...childMessages, ...turnMessages];
      const toolCalls = (choice?.message.tool_calls ?? []).map(toLocalToolCall);
      const assistantMessage = buildAssistantBatchMessage(content, toolCalls);
      if (assistantMessage) {
        turnMessages.push(assistantMessage);
      }

      if (toolCalls.length === 0) {
        if (hasUsage(totalUsage)) {
          this.recordUsage(totalUsage, "task", childRuntime.modelId);
        }
        const output = assistantText.trim() || `Task completed. Last action: ${lastActivity}`;
        return {
          success: true,
          output,
          task: {
            agent: request.agent,
            description: request.description,
            summary: firstLine(output),
            activity: lastActivity,
          },
        };
      }

      const toolParts: ExecutedBatchTool[] = [];
      for (const toolCall of toolCalls) {
        const nextActivity = formatSubagentActivity(
          toolCall.function.name,
          parseToolArgumentsOrRaw(toolCall.function.arguments),
        );
        lastActivity = nextActivity;
        onActivity?.(nextActivity);

        const executed = await this.executeBatchToolCall(childTools, toolCall, requestMessages, signal);
        toolParts.push({
          toolCall,
          input: executed.input,
          toolResult: executed.result,
        });
      }

      const toolMessage = buildToolBatchMessage(toolParts);
      if (toolMessage) {
        turnMessages.push(toolMessage);
      }

      if (batchNoProgress) {
        batchRounds.push({
          toolCalls: toolParts.map((p) => ({
            toolCallId: p.toolCall.id,
            toolName: p.toolCall.function.name,
            input: p.input,
          })),
          toolResults: toolParts.map((p) => ({ toolCallId: p.toolCall.id, output: p.toolResult })),
        });
        if (batchNoProgress(batchRounds)) {
          console.error(
            `[orchestrator] batch sub-agent stopped after ${round + 1} rounds: rounds only repeated earlier calls with identical results (no progress)`,
            { agent: request.agent, model: childRuntime.modelId },
          );
          if (hasUsage(totalUsage)) {
            this.recordUsage(totalUsage, "task", childRuntime.modelId);
          }
          const output =
            assistantText.trim() ||
            `Task stopped: no progress after ${round + 1} batch rounds. Last action: ${lastActivity}`;
          return {
            success: false,
            output,
            task: { agent: request.agent, description: request.description, summary: output, activity: lastActivity },
          };
        }
      }
    }

    if (hasUsage(totalUsage)) {
      this.recordUsage(totalUsage, "task", childRuntime.modelId);
    }
    const output = assistantText.trim() || `Task stopped after ${maxSteps} batch rounds. Last action: ${lastActivity}`;
    return {
      success: false,
      output,
      task: {
        agent: request.agent,
        description: request.description,
        summary: output,
        activity: lastActivity,
      },
    };
  }

  /**
   * Run a sub-agent task by spawning a child `streamText` session.
   *
   * Phase 12.3 — body extracted to `StreamRunner` (`./stream-runner.ts`).
   * This method now builds the DI dep set and delegates to
   * `StreamRunner.run()`. Public signature is unchanged so all callers
   * (`runTask`, `tools/registry`, batch path, council path) work as before.
   */
  async runTaskRequest(
    request: TaskRequest,
    onActivity?: (detail: string) => void,
    abortSignal?: AbortSignal,
  ): Promise<ToolResult> {
    // Background jobs enter here without processMessage's auth initialization.
    await this._initOAuthProvider();
    if (request.modelId && !(globalThis as Record<string, unknown>).__muonroiMockModel) {
      const workerProvider = detectProviderForModel(request.modelId);
      if (!hasProviderFactory(workerProvider)) {
        const key = await loadKeyForProvider(workerProvider).catch((err) => {
          logger.file("warn", "orchestrator", "Worker provider API key unavailable; checking OAuth", {
            provider: workerProvider,
            error: err instanceof Error ? err.message : String(err),
          });
          return undefined;
        });
        await createProviderFactoryAsync(workerProvider, key ? { apiKey: key } : {});
      }
    }
    const provider = this.requireProvider();
    const deps: StreamRunnerDeps = {
      resolveModelForTask: (task) => this._resolveModelForTask(task),
      getModelId: () => this.modelId,
      getPermissionMode: () => this.permissionElevationRestoreTo ?? this.permissionMode,
      getProviderId: () => this.providerId,
      getBash: () => this.bash,
      getMaxToolRounds: () => this.maxToolRounds,
      getMaxTokens: () => this.maxTokens,
      isBatchApiEnabled: () => this.batchApi,
      getCrossTurnDedup: () => this._crossTurnDedup,
      getReadBudget: () => this._readBudget,
      recordUsage: (usage, source, model, shape) => this.recordUsage(usage, source, model, shape),
      setCurrentCallId: (id) => {
        this._currentCallId = id;
      },
      setLastProviderOptionsShape: (shape) => {
        this._lastProviderOptionsShape = shape;
      },
      getSessionId: () => this.session?.id,
      getPromptCacheSessionId: () => this.getPromptCacheSessionId(),
      runTaskRequestBatch: (args) => this.runTaskRequestBatch(args),
    };
    const runner = new StreamRunner(deps);
    return runner.run(request, onActivity, abortSignal);
  }

  private async runTask(request: TaskRequest, abortSignal?: AbortSignal): Promise<ToolResult> {
    if (this.mode !== "agent" && request.agent !== "explore")
      return { success: false, output: "worker_role_refused: ask/plan mode permits read-only exploration only." };
    if (this.executionRole === "orchestrator") {
      try {
        request = await validateWorkerSelection(request, this.provider ? this.providerId : undefined, this.modelId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.file("warn", "orchestrator", "Worker dispatch refused", { error: message });
        return { success: false, output: message };
      }
      const authRefusal = await this.workerAuthFanoutRefusal(request.modelId);
      if (authRefusal) return { success: false, output: authRefusal };
    }
    if (this.executionRole === "orchestrator" || request.background || request.reviewOf) {
      const started = await this.runDelegation(request, abortSignal, true);
      if (!started.success || request.background === true || !started.delegation) return started;
      return this.waitForDelegation(started.delegation.id, abortSignal);
    }
    const startInput: SubagentStartHookInput = {
      hook_event_name: "SubagentStart",
      agent_type: request.agent,
      description: request.description,
      session_id: this.session?.id,
      cwd: this.bash.getCwd(),
    };
    await this.fireHook(startInput, abortSignal).catch(this.hookFailed("SubagentStart"));

    let result: ToolResult;
    try {
      result = await withStreamRetry(
        () =>
          this.runTaskRequest(
            request,
            (detail) => {
              if (abortSignal?.aborted) return;
              this.emitSubagentStatus({
                agent: request.agent,
                description: request.description,
                detail,
              });
            },
            abortSignal,
          ),
        {
          signal: abortSignal,
          onRetry: (info) => {
            // Emit harness telemetry
            try {
              const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                | { emitEvent: (e: unknown) => void }
                | undefined;
              _ar?.emitEvent({
                t: "event",
                kind: "stream-retry",
                ...info,
              });
            } catch {
              /* best-effort */
            }
            try {
              if (this.session) {
                logInteraction(this.session.id, "stream_retry", {
                  data: {
                    attempt: info.attempt,
                    maxAttempts: info.maxAttempts,
                    errorName: info.errorName,
                    errorMessage: info.errorMessage.slice(0, 200),
                    nextDelayMs: info.nextDelayMs,
                  },
                });
              }
            } catch {
              /* fail-open */
            }
          },
        },
      );
    } finally {
      this.emitSubagentStatus(null);
    }

    const stopInput: SubagentStopHookInput = {
      hook_event_name: "SubagentStop",
      agent_type: request.agent,
      description: request.description,
      success: result.success,
      session_id: this.session?.id,
      cwd: this.bash.getCwd(),
    };
    await this.fireHook(stopInput, abortSignal).catch(this.hookFailed("SubagentStop"));

    return result;
  }

  private async runDelegation(
    request: TaskRequest,
    abortSignal?: AbortSignal,
    nativeTask = false,
  ): Promise<ToolResult> {
    if (this.mode !== "agent" && request.agent !== "explore")
      return { success: false, output: "worker_role_refused: ask/plan mode permits read-only exploration only." };
    if (this.executionRole === "orchestrator") {
      try {
        request = await validateWorkerSelection(request, this.provider ? this.providerId : undefined, this.modelId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.file("warn", "orchestrator", "Background dispatch refused", { error: message });
        return { success: false, output: message };
      }
    }
    const taskCreatedInput: TaskCreatedHookInput = {
      hook_event_name: "TaskCreated",
      agent_type: request.agent,
      description: request.description,
      session_id: this.session?.id,
      cwd: this.bash.getCwd(),
    };
    await this.fireHook(taskCreatedInput, abortSignal).catch(this.hookFailed("TaskCreated"));

    let result: ToolResult;
    try {
      if (abortSignal?.aborted) {
        return { success: false, output: "[Cancelled]" };
      }

      // CLI half of the fan-out rule: the system prompt tells the agent the
      // same limit (applyRateLimitRule), this enforces it. Past it, extra agents
      // only queue on — or 429 against — the one shared account budget.
      const refusal = await this.parallelDelegationRefusal();
      if (refusal) return { success: false, output: refusal };

      const start = nativeTask
        ? this.delegations.startTask.bind(this.delegations)
        : this.delegations.start.bind(this.delegations);
      result = await start(request, {
        model: this.modelId,
        sandboxMode: this.bash.getSandboxMode(),
        sandboxSettings: this.bash.getSandboxSettings(),
        maxToolRounds: request.maxToolRounds ?? this.maxToolRounds,
        maxTokens: this.maxTokens,
        batchApi: this.batchApi,
        permissionMode: this.permissionElevationRestoreTo ?? this.permissionMode,
        workerProviderId: request.modelId ? getModelInfo(request.modelId)?.provider : undefined,
        workerAuthMode: request.modelId ? authModeForModel(request.modelId) : undefined,
        workerApiKey:
          request.modelId && getModelInfo(request.modelId)?.provider === this.providerId && this.apiKey !== "oauth"
            ? (this.apiKey ?? undefined)
            : undefined,
      });
      if (result.success) {
        const note = await this.delegationCapacityNote();
        if (note) result = { ...result, output: `${result.output ?? ""}\n${note}` };
      }
    } catch (err: unknown) {
      if (abortSignal?.aborted) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      result = {
        success: false,
        output: `Delegation failed: ${msg}`,
      };
    }

    // A native worker receipt acknowledges launch; completion belongs to the child.
    if (nativeTask) return result;
    const taskCompletedInput: TaskCompletedHookInput = {
      hook_event_name: "TaskCompleted",
      agent_type: request.agent,
      description: request.description,
      success: result.success,
      session_id: this.session?.id,
      cwd: this.bash.getCwd(),
    };
    await this.fireHook(taskCompletedInput, abortSignal).catch(this.hookFailed("TaskCompleted"));

    return result;
  }

  /**
   * Refusal when a worker on this provider already failed authentication in this
   * session (typed `auth-failure` observation on its job record). Fail-open on an
   * unreadable delegation registry: the dispatch itself then reports any 401.
   */
  private async workerAuthFanoutRefusal(modelId: string | undefined): Promise<string | null> {
    if (!modelId) return null;
    const provider = getModelInfo(modelId)?.provider;
    if (!provider) return null;
    try {
      const refusal = authFanoutRefusal(await this.delegations.list(), provider);
      if (refusal)
        logger.file("warn", "orchestrator", "Worker dispatch refused after provider auth failure", { provider });
      return refusal;
    } catch (err) {
      logger.warn("orchestrator", "worker auth fan-out check skipped", { error: String(err) });
      return null;
    }
  }

  /** Refusal text when starting one more background agent would exceed the parallel limit. */
  private async parallelDelegationRefusal(): Promise<string | null> {
    const info = getModelInfo(this.modelId);
    if (!info?.provider) return null;
    const max = maxParallelBackgroundAgents(effectiveRateLimits(info)?.concurrency);
    let running: number;
    try {
      running = (await this.delegations.list()).filter((d) => d.status === "running").length;
    } catch (err) {
      // Fail-open: an unreadable delegations dir must not block delegation —
      // the ledger still paces whatever starts.
      logger.warn("orchestrator", "parallel delegation check skipped", { error: String(err) });
      return null;
    }
    return running >= max ? parallelLimitRefusal(info.provider, running, max) : null;
  }

  /** Capacity warning for the provider this session's agents share, or null below its limit. */
  private async delegationCapacityNote(): Promise<string | null> {
    try {
      const info = getModelInfo(this.modelId);
      const limits = effectiveRateLimits(info);
      if (!info?.provider || !limits?.concurrency) return null;
      const running = (await this.delegations.list()).filter((d) => d.status === "running").length;
      return providerCapacityNote({ provider: info.provider, ...limits, agents: running + 1 });
    } catch (err) {
      logger.debug("orchestrator", "delegation capacity note skipped", { error: String(err) });
      return null;
    }
  }

  private async readDelegation(
    id: string,
    artifact?: import("../types/index.js").DelegationArtifactReadInput,
  ): Promise<ToolResult> {
    try {
      if (artifact?.toolCallId)
        return this.delegations.readToolArtifact(
          id,
          artifact.toolCallId,
          artifact.resultVersion,
          artifact.offset,
          artifact.maxChars,
        );
      const read = await this.delegations.readResult(
        id,
        !this._helperParentSessionId || this.session?.id === this._helperParentSessionId,
        artifact && (artifact.offset !== undefined || artifact.maxChars !== undefined)
          ? { offset: artifact.offset, maxChars: artifact.maxChars }
          : undefined,
      );
      surfaceWorkerGrounding(read.output, id);
      return read;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn("orchestrator", "Failed to read delegation result", { id, error: msg });
      return {
        success: false,
        output: `Failed to read delegation: ${msg}`,
      };
    }
  }

  private async waitForDelegation(id: string, signal?: AbortSignal): Promise<ToolResult> {
    const result = await this.delegations.waitResult(id, signal);
    if (result.success && result.output?.includes("status=running")) await this.consumeBackgroundNotifications();
    surfaceWorkerGrounding(result.output, id);
    return result;
  }

  private async sendDelegation(
    id: string,
    message: string,
    replyTo: string | undefined,
    toolCallId: string,
    signal?: AbortSignal,
    writeScope?: string[],
  ): Promise<ToolResult> {
    if (
      this.executionRole !== "orchestrator" ||
      (this._helperParentSessionId && this.session?.id !== this._helperParentSessionId)
    )
      return { success: false, output: "Only the owning main may send worker instructions/replies." };
    const sent = await this.delegations.sendMessage(
      id,
      message,
      replyTo,
      toolCallId,
      ...(writeScope !== undefined ? [writeScope] : []),
    );
    if (!sent.success || !replyTo?.trim() || isTuiActive()) return sent;
    const next = await this.waitForDelegation(id, signal);
    return { ...next, output: `${sent.output}\n\n${next.output}` };
  }

  /** Delivery watermark at the start of the current model turn (see consumeNotificationsForTurn). */
  private _turnVisibleDeliverySeq = 0;
  /** Wall clock taken right after the turn's pre-stream consume; deliveries at or before it were in the prompt. */
  private _turnDeliveryCutoff: string | undefined;

  /**
   * Pre-stream notification consume for a model turn. Every notice appended
   * here is in this turn's starting prompt, so it is "read" once the turn
   * completes. Mid-turn consumes (waitForDelegation) do not move the watermark:
   * the running stream never sees deps.messages (tool-engine onStepFinish note).
   */
  private async consumeNotificationsForTurn(): Promise<string[]> {
    const notices = await this.consumeBackgroundNotifications();
    this._turnVisibleDeliverySeq = this.delegations.currentDeliverySeq();
    this._turnDeliveryCutoff = new Date().toISOString();
    return notices;
  }

  /**
   * Host ACK of results a completed model turn processed (replaces the
   * model-called delegation_ack): full inline notices from this turn's prompt,
   * and full delegation_read results followed by a later assistant step.
   */
  private acknowledgeProcessedResults(newMessages: readonly ModelMessage[]): void {
    if (
      this.executionRole !== "orchestrator" ||
      process.env.MUONROI_BACKGROUND_CHILD === "1" ||
      (this._helperParentSessionId && this.session?.id !== this._helperParentSessionId)
    )
      return;
    const lastAssistant = newMessages.map((m) => m.role).lastIndexOf("assistant");
    const readTexts: string[] = [];
    newMessages.slice(0, Math.max(0, lastAssistant)).forEach((message) => {
      if (message.role !== "tool" || !Array.isArray(message.content)) return;
      for (const part of message.content) {
        if (part.type !== "tool-result" || part.toolName !== "delegation_read") continue;
        const output = part.output as { type?: string; value?: unknown } | undefined;
        readTexts.push(typeof output?.value === "string" ? output.value : JSON.stringify(output?.value ?? ""));
      }
    });
    void this.delegations
      .acknowledgeProcessed(this._turnVisibleDeliverySeq, readTexts, this._turnDeliveryCutoff)
      .then((acked) => {
        if (acked.length) logger.file("info", "orchestrator", "Host-acknowledged processed results", { acked });
      })
      .catch((err) => {
        logger.warn("orchestrator", "Host acknowledgement of processed results failed", { error: String(err) });
      });
  }

  private async acceptDelegation(input: import("../types/index.js").DelegationAcceptanceInput): Promise<ToolResult> {
    if (
      this.executionRole !== "orchestrator" ||
      (this._helperParentSessionId && this.session?.id !== this._helperParentSessionId)
    )
      return { success: false, output: "Only the owning main may accept implementation evidence." };
    return this.delegations.accept(input);
  }

  async startCouncil(input: {
    topic: string;
    reason: string;
    context: string;
    outputContract: string;
  }): Promise<ToolResult> {
    if (this.executionRole !== "orchestrator")
      return { success: false, output: "Only main may convene a background council." };
    const refusal = await this.parallelDelegationRefusal();
    if (refusal) return { success: false, output: refusal };
    return this.delegations.startCouncil(input, {
      model: this.modelId,
      sandboxMode: this.bash.getSandboxMode(),
      sandboxSettings: this.bash.getSandboxSettings(),
      maxToolRounds: this.maxToolRounds,
      maxTokens: this.maxTokens,
      permissionMode: this.permissionElevationRestoreTo ?? this.permissionMode,
      workerAuthMode: authModeForModel(this.modelId),
      workerProviderId: this.providerId,
      workerApiKey: this.apiKey !== "oauth" ? (this.apiKey ?? undefined) : undefined,
    });
  }

  getCouncilSynthesis(): string | null {
    return this.councilManager.lastSynthesis;
  }

  async startPlanReview(
    input: import("../workflow/async-plan-review.js").PlanReviewDispatch,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    signal?.throwIfAborted();
    if (this.executionRole !== "orchestrator")
      return { success: false, output: "Only main may dispatch a native background plan review." };
    const refusal = await this.parallelDelegationRefusal();
    if (refusal) return { success: false, output: refusal };
    return this.delegations.startPlanReview(
      input,
      {
        model: this.modelId,
        sandboxMode: this.bash.getSandboxMode(),
        sandboxSettings: this.bash.getSandboxSettings(),
        maxToolRounds: this.maxToolRounds,
        maxTokens: this.maxTokens,
        permissionMode: this.permissionElevationRestoreTo ?? this.permissionMode,
        workerAuthMode: authModeForModel(this.modelId),
        workerProviderId: this.providerId,
        workerApiKey: this.apiKey !== "oauth" ? (this.apiKey ?? undefined) : undefined,
      },
      signal,
    );
  }

  async readPlanReview(
    input: import("../workflow/async-plan-review.js").PlanReviewRead,
  ): Promise<import("../workflow/async-plan-review.js").CompletedPlanReview> {
    if (this.executionRole !== "orchestrator") throw new Error("Only main may complete a native plan review.");
    return this.delegations.readPlanReview(input);
  }

  private async listDelegations(): Promise<ToolResult> {
    try {
      const delegations = await this.delegations.list();
      if (delegations.length === 0) {
        return {
          success: true,
          output: "No delegations found for this project.",
        };
      }

      const lines = delegations.map((delegation) => {
        const title = delegation.description || delegation.id;
        const delivery =
          delegation.deliveryStatus === "acknowledged" ? "delivered" : (delegation.deliveryStatus ?? "pending");
        const acknowledgement = !delegation.resultVersion
          ? "not_ready"
          : delegation.deliveryStatus === "acknowledged"
            ? "acknowledged"
            : "pending";
        const details = [
          delegation.summary,
          ...(delegation.failureKind ? [`failureKind=${delegation.failureKind}`] : []),
          ...(delegation.effects ? [`effects=${JSON.stringify(delegation.effects)}`] : []),
          ...(delegation.writtenPaths ? [`writtenPaths=${JSON.stringify(delegation.writtenPaths)}`] : []),
          ...(delegation.writeConflictPaths
            ? [`writeConflictPaths=${JSON.stringify(delegation.writeConflictPaths)} (file changed since worker read)`]
            : []),
          ...(delegation.writeScope !== undefined
            ? [`writeScopeVersion=${delegation.writeScopeVersion} writeScope=${JSON.stringify(delegation.writeScope)}`]
            : []),
          ...(delegation.resultVersion ? [`resultVersion=${delegation.resultVersion}`] : []),
        ];
        return `- \`${delegation.id}\` [execution=${delegation.status}] [delivery=${delivery}] [ack=${acknowledgement}] ${title}\n  ${details.join("\n  ")}`;
      });

      return {
        success: true,
        output: `## Delegations\n\n${lines.join("\n")}`,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        output: `Failed to list delegations: ${msg}`,
      };
    }
  }

  private async killDelegation(id: string): Promise<ToolResult> {
    try {
      return await this.delegations.kill(id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        output: `Failed to terminate delegation: ${msg}`,
      };
    }
  }

  private getCompactionSettings(contextWindow?: number): CompactionSettings {
    let keepRecentTokens = DEFAULT_KEEP_RECENT_TOKENS;

    // For models with very large context windows, keep more recent tokens
    if (contextWindow && contextWindow > 200_000) {
      keepRecentTokens = Math.min(100_000, Math.max(20_000, Math.floor(contextWindow * 0.1)));
    }

    // For long sessions, reduce keepRecentTokens slightly to slow context growth
    // (0.85 instead of old 0.75 — session bf58d0f46b51 showed 0.75 created a
    // tight compact-loop: keep 15K → add 50K tool results → re-compact immediately).
    if (this._compactionStats.count >= 2) {
      keepRecentTokens = Math.floor(keepRecentTokens * 0.85);
    }

    // For sub-sessions, reduce keepRecentTokens to 8000 to keep active history light
    try {
      if (this.session) {
        const { getDatabase } = require("../storage/db.js");
        const db = getDatabase();
        const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(this.session.id) as
          | { parent_session_id: string | null }
          | undefined;
        if (row?.parent_session_id) {
          keepRecentTokens = 8000;
        }
      }
    } catch (err) {
      // Sub-session lookup failed: keep the default keepRecentTokens. Debug —
      // this runs on every compaction-settings read.
      logger.debug("orchestrator", "getCompactionSettings: sub-session lookup failed", {
        sessionId: this.session?.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return {
      reserveTokens: Math.max(this.maxTokens, DEFAULT_RESERVE_TOKENS),
      keepRecentTokens,
    };
  }

  private _resolveCompactModel(): string {
    return this._resolveModelForTask("compact");
  }

  private _resolveModelForTask(task: ModelTaskKind): string {
    const parentTier = getModelInfo(this.modelId)?.tier;
    // Round 2 (G3 HIGH) / round 3 (MEDIUM correction): a project model pin
    // holds for automatic task-model resolution through this SHARED
    // resolver — see `resolveModelForTask`'s `opts.pinned` doc comment in
    // sub-agent-model-tier.ts — but NOT for `task === "compact"`.
    // Round 2 applied the pin unconditionally here, which pinned
    // compaction too: compaction is deliberately on its own cheap tier
    // table (`TASK_TIER_PREFS.compact = ["fast","balanced"]`) precisely so
    // a session summarization pass never rides the expensive pinned model —
    // the pin exists to keep JUDGEMENT turns (the sub-agent dispatch this
    // resolver otherwise serves: explore/general/verify) on the pinned
    // model, not to make every internal housekeeping call as expensive as
    // the orchestrator's own turns. `task !== "compact"` is the only
    // exclusion needed: stream-runner.ts's sub-agent dispatch never passes
    // "compact" (that task kind is only ever requested by
    // `_resolveCompactModel` below), so this one condition fully separates
    // "delegated sub-agent/sub-session dispatch" (pinned) from
    // "compaction" (never pinned) without threading a second parameter
    // through the DI interface.
    //
    // Round 9 (HR8, owner correction to round 2's G3): making sub-agent
    // dispatch inherit the main session's `model` pin unconditionally was
    // the owner's own mistake to fix, not a bug in the pin mechanism itself
    // — the owner's framework wants the orchestrator tier (main session) and
    // worker tier (sub-agents/sub-sessions) to be able to run DIFFERENT
    // models. `subAgentModel`, when set, is what delegated (non-"compact")
    // dispatch pins to INSTEAD of `this.modelId` — same "pinned" bypass of
    // tier resolution, just aimed at a different model string. Unset means
    // exactly today's behaviour (falls through to `this.modelId` +
    // `isModelPinnedByProject()`, unchanged).
    const subAgentModel = task !== "compact" ? getProjectSubAgentModel() : undefined;
    return resolveModelForTask(task, this.providerId, subAgentModel ?? this.modelId, undefined, {
      parentTier,
      pinned: task !== "compact" && (subAgentModel !== undefined || isModelPinnedByProject()),
    });
  }

  private async getContextProtection(): Promise<import("./working-context.js").ContextProtection> {
    const { WORKING_CONTEXT_TAG } = await import("./working-context.js");
    const jobs = await this.delegations.list();
    const seqs = this.conversation.seqs();
    return {
      pinned: this.conversation
        .view()
        .filter(
          (m, i) =>
            (seqs[i] !== null && this._pinnedSeqs.has(seqs[i]!)) ||
            (m.role === "system" &&
              !isCompactionSummaryMessage(m) &&
              !(typeof m.content === "string" && m.content.startsWith(`${WORKING_CONTEXT_TAG}\n`))),
        ),
      pendingJobIds: jobs
        .filter((j) => j.status === "running" || !j.resultVersion || j.deliveryStatus !== "acknowledged")
        .map((j) => j.id),
    };
  }

  /**
   * The live delegation ledger to carry across a compaction, or null when this
   * is not a main session, nothing is live, or the registry cannot be read.
   * Never throws: a ledger fault must not block the compaction it follows.
   */
  private async loadCompactionDelegations(): Promise<Awaited<ReturnType<DelegationManager["ledgerSnapshot"]>>> {
    if (this.executionRole !== "orchestrator" || process.env.MUONROI_BACKGROUND_CHILD === "1") return [];
    try {
      return await this.delegations.ledgerSnapshot();
    } catch (err) {
      logger.warn("orchestrator", "[compaction] delegation ledger snapshot failed; compacting without it", {
        sessionId: this.session?.id,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
      return [];
    }
  }

  /**
   * Manual `/compact` replaces history with `[summary]` outside
   * `compactForContext`; this re-attaches the host ledger to that result.
   * Drops any stale ledger and inserts the fresh one right after a leading
   * compaction summary.
   */
  async carryDelegationLedgerAfterCompaction(): Promise<void> {
    const delegations = await this.loadCompactionDelegations();
    const ledger = formatDelegationLedger(delegations);
    const acknowledged = new Set(
      delegations
        .filter((entry) => entry.acknowledged && entry.resultVersion)
        .map((entry) => `${entry.id}:${entry.resultVersion}`),
    );
    const keep = this.conversation
      .view()
      .map(
        (m) =>
          !isDelegationLedgerMessage(m) &&
          !(m.role === "system" && acknowledged.has(delegationNoticeIdentity(m.content) ?? "")),
      );
    const messages = this.conversation.view().filter((_, i) => keep[i]);
    const seqs = this.conversation.seqs().filter((_, i) => keep[i]);
    if (isCompactionSummaryMessage(messages[0]) && this.session) {
      const cwd = this.bash.getCwd();
      const { WorkingContext, retainWorkingContext } = await import("./working-context.js");
      const history = messages.some((message) => message.role === "user" || isOriginalRequestMessage(message))
        ? messages
        : loadRawTranscript(this.session.id);
      const original = retainOriginalUserRequest(history, messages);
      if (original && !messages.includes(original)) {
        messages.splice(1, 0, original);
        seqs.splice(1, 0, null);
      }
      const workingReceipt =
        process.env.MUONROI_PROGRESSIVE_CONTEXT !== "0" ? retainWorkingContext(history, this.session.id, cwd) : null;
      if (workingReceipt && history !== messages) {
        messages.splice(1, 0, workingReceipt);
        seqs.splice(1, 0, null);
      }
      if (workingReceipt || delegations.length) {
        const summary = getCompactionSummaryText(messages[0])!;
        messages[0] = createCompactionSummaryMessage(
          reconcileCheckpointSummary(summary, {
            workingRevision: workingReceipt
              ? new WorkingContext(this.session.id, cwd, history).snapshot().revision
              : undefined,
            hasDelegationLedger: delegations.length > 0,
          }),
        );
      }
    }
    if (ledger) {
      const at = isCompactionSummaryMessage(messages[0]) ? 1 : 0;
      messages.splice(at, 0, createDelegationLedgerMessage(ledger));
      seqs.splice(at, 0, null);
    }
    this.conversation.restore(messages, seqs);
  }

  /**
   * Re-attach a FRESH ledger after main's history was reloaded from storage
   * (`--session` resume / picker relaunch, or the parent reload after a helper
   * sub-session). The 0ce416b0 ledger is message-region only and never
   * persisted, so without this a resumed orchestrator saw no live workers until
   * its next compaction — the exact blind spot that caused the duplicate
   * dispatch in session 4edc02516a92. Same placement and stale-replacement as
   * the compaction carry; regenerated from the registry, never a stored copy.
   * One-shot: the flag is cleared before the await so a concurrent idle-tick
   * and turn start cannot both insert (and the carry is idempotent anyway).
   */
  private async restoreDelegationLedgerIfPending(): Promise<void> {
    if (!this._delegationLedgerRestorePending) return;
    this._delegationLedgerRestorePending = false;
    if (this.executionRole !== "orchestrator" || process.env.MUONROI_BACKGROUND_CHILD === "1") return;
    await this.carryDelegationLedgerAfterCompaction();
  }

  private async compactForContext(
    provider: LegacyProvider,
    system: string,
    contextWindow: number,
    signal: AbortSignal,
    settings = this.getCompactionSettings(contextWindow),
    force = false,
  ): Promise<boolean> {
    if (!this.session) return false;

    const { WorkingContext, WORKING_CONTEXT_TAG, retainWorkingContext } = await import("./working-context.js");
    const isWorkingContextReceiptMessage = (m: ModelMessage): boolean =>
      m.role === "system" && typeof m.content === "string" && m.content.startsWith(`${WORKING_CONTEXT_TAG}\n`);
    const working = new WorkingContext(this.session.id, this.bash.getCwd(), this.conversation.view());
    try {
      working.setProtection(await this.getContextProtection());
    } catch (err) {
      logger.file("warn", "orchestrator", "Compaction pruning protections unavailable", { error: String(err) });
      working.setProtection({ unavailable: true });
    }
    // The protection lookup above awaited: read the conversation as it is now.
    working.setSource(this.conversation.view());
    const pruningEnabled = process.env.MUONROI_PROGRESSIVE_CONTEXT !== "0" && working.active();
    const projectedHistory = pruningEnabled ? working.project(this.conversation.view()) : this.conversation.view();
    const workingReceipt =
      process.env.MUONROI_PROGRESSIVE_CONTEXT !== "0"
        ? retainWorkingContext(this.conversation.view(), this.session.id, this.bash.getCwd())
        : null;
    const sourceMessages = workingReceipt ? [workingReceipt, ...projectedHistory] : projectedHistory;
    // A final prepared request also includes tool schemas and output reserve.
    // Its explicit overflow retry must not be vetoed by this history-only check.
    if (
      (pruningEnabled || contextWindow > 200_000) &&
      !force &&
      !shouldCompactContext(estimateConversationTokens(system, sourceMessages), contextWindow, settings)
    ) {
      const measurements = working.measurements();
      if (measurements.contextPrunedChars > 0)
        logInteraction(this.session.id, "compaction", {
          eventSubtype: "context_pruning",
          data: { ...measurements, mode: "working-set", canonicalHistoryUnchanged: true, summaryCalls: 0 },
        });
      return measurements.contextPrunedChars > 0;
    }

    // Phase 1: ask the compaction proposer model whether to compact and what to keep/drop.
    // Only compact if the model says yes. On error/skip, fall back to heuristic.
    const compactModelId = this._resolveCompactModel();
    const proposal = await proposeCompaction(compactModelId, sourceMessages, signal, this.getPromptCacheSessionId());

    if (proposal !== null) {
      // Model decided — compact only if model says shouldCompact
      if (force) {
        // force always proceeds; the proposer's actions still guide what to keep/drop
      } else if (!proposal.shouldCompact) {
        return false;
      }
    } else {
      // Proposer unavailable — fall back to heuristic token-threshold check
      if (
        !force &&
        !shouldCompactContext(estimateConversationTokens(system, this.conversation.view()), contextWindow, settings)
      ) {
        return false;
      }
    }

    const delegationEntries = await this.loadCompactionDelegations();
    const acknowledged = new Set(
      delegationEntries
        .filter((entry) => entry.acknowledged && entry.resultVersion)
        .map((entry) => `${entry.id}:${entry.resultVersion}`),
    );
    const keepCheckpointInput = (message: ModelMessage) =>
      !isOriginalRequestMessage(message) &&
      !(message.role === "system" && acknowledged.has(delegationNoticeIdentity(message.content) ?? ""));
    const compactableMessages = sourceMessages.filter(keepCheckpointInput);
    const preparation = prepareCompaction(compactableMessages, system, settings);
    if (!preparation) {
      logger.file("info", "orchestrator", "[compaction] nothing older than the kept tail to summarize", {
        // Key names avoid "token": the file logger redacts any key matching it.
        messages: sourceMessages.length,
        historyEst: estimateConversationTokens("", sourceMessages),
        keepRecentEst: settings.keepRecentTokens,
        force,
      });
      return false;
    }
    // The contiguous suffix the cut point chose — anything kept beyond it is
    // kept only by a protection, and is what enforceCompactionBudget shrinks first.
    const verbatimTail = new Set<ModelMessage>(preparation.keptMessages);
    if (pruningEnabled) {
      const protectedEvidence = working.retainedMessages(sourceMessages);
      const kept = new Set([...preparation.keptMessages, ...protectedEvidence]);
      preparation.messagesToSummarize = preparation.messagesToSummarize.filter((m) => !protectedEvidence.has(m));
      preparation.turnPrefixMessages = preparation.turnPrefixMessages.filter((m) => !protectedEvidence.has(m));
      preparation.keptMessages = compactableMessages.filter((m) => kept.has(m));
    }
    // A ledger from an earlier compaction is a stale registry snapshot: never
    // feed it to the summarizer (it would launder old job state into the new
    // summary) and never keep it — a fresh one is re-emitted below.
    preparation.messagesToSummarize = preparation.messagesToSummarize.filter((m) => !isDelegationLedgerMessage(m));
    preparation.turnPrefixMessages = preparation.turnPrefixMessages.filter((m) => !isDelegationLedgerMessage(m));
    preparation.keptMessages = preparation.keptMessages.filter((m) => !isDelegationLedgerMessage(m));
    // Same for working-set receipts: only the newest (`workingReceipt`, re-inserted
    // below) is authoritative. Session c2fda568be6b carried 41 stale receipts
    // (117,528 tokens) because each compaction added one and none was dropped.
    if (workingReceipt) {
      preparation.keptMessages = preparation.keptMessages.filter(
        (m) => m === workingReceipt || !isWorkingContextReceiptMessage(m),
      );
    }
    if (workingReceipt || delegationEntries.length) {
      const ledger = {
        workingRevision: workingReceipt ? working.snapshot().revision : undefined,
        hasDelegationLedger: delegationEntries.length > 0,
      };
      preparation.checkpointLedger = ledger;
      if (preparation.previousSummary)
        preparation.previousSummary = reconcileCheckpointSummary(preparation.previousSummary, ledger);
    }
    const originalRequest = retainOriginalUserRequest(this.conversation.view(), preparation.keptMessages);

    const trigger = force ? "manual" : "auto";

    // Fire-and-forget: notify EE of stale suggestions before compaction
    const { surfacedIds, timestamp } = getLastSurfacedState();
    if (surfacedIds.length > 0) {
      getDefaultEEClient()
        .promptStale({
          state: { surfacedIds, timestamp },
          nextPromptMeta: { trigger: "auto-compact", cwd: this.bash.getCwd(), tenantId: getTenantId() },
        })
        .catch((err: unknown) => {
          // Fire-and-forget: a stale-suggestion notice must not block compaction.
          logger.debug("orchestrator", "[compactForContext] EE promptStale failed", {
            sessionId: this.session?.id,
            error: (err as Error)?.message,
          });
        });
    }

    // Emit pre-compact transcript snapshot so lessons survive the rewrite.
    try {
      emitTranscriptToDisk(this.conversation.view(), this.session?.id ?? null, "cli-compact", this.bash.getCwd());
    } catch (err) {
      // Fail-open: the snapshot is for lesson extraction; compaction proceeds without it.
      logger.warn("orchestrator", "[compactForContext] pre-compact transcript snapshot failed", {
        sessionId: this.session?.id,
        error: (err as Error)?.message,
      });
    }

    const preCompactInput: PreCompactHookInput = {
      hook_event_name: "PreCompact",
      trigger,
      session_id: this.session?.id,
      cwd: this.bash.getCwd(),
    };
    await this.fireHook(preCompactInput, signal).catch((err: unknown) => {
      logger.warn("orchestrator", "[compactForContext] PreCompact hook failed", {
        sessionId: this.session?.id,
        error: (err as Error)?.message,
      });
    });

    const keptSeqs = preparation.keptMessages.map((m) => this.conversation.seqAt(this.conversation.indexOf(m)));
    const firstKeptSeq = keptSeqs.find((seq): seq is number => seq !== null) ?? getNextMessageSequence(this.session.id);
    const compactStartedAt = Date.now();
    const isSubSession = await (async () => {
      try {
        if (!this.session) return false;
        const { getDatabase } = await import("../storage/db.js");
        const db = getDatabase();
        const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(this.session.id) as
          | { parent_session_id: string | null }
          | undefined;
        return !!row?.parent_session_id;
      } catch (err) {
        // Unknown parentage is treated as a top-level session.
        logger.warn("orchestrator", "[compactForContext] sub-session lookup failed; treating as top-level", {
          sessionId: this.session?.id,
          error: (err as Error)?.message,
        });
        return false;
      }
    })();

    // C2 — the summarizing compaction is performed by a DIFFERENT model
    // (`proposeCompaction` / `generateCompactionSummary`) that only sees a
    // serialized transcript; it cannot know which files the working agent still
    // needs open. When the main-context agent HAS said what must survive (the
    // `focus` argument of the `compact` tool), hand that to the summarizer as a
    // hard requirement, MERGED with (never replacing) the sub-session
    // instruction. Measured harm without it: interaction_logs id=6313
    // (session e28336959a62, 2026-09-09T02:30:54.991Z, 61472 -> 24470 tokens),
    // after which the agent re-read the files it was working on.
    let customInstructions: string | undefined;
    try {
      customInstructions = buildCompactionCustomInstructions({ isSubSession, agentFocus: getCompactionFocus() });
    } catch (err) {
      // Fail open — a fault in the consult path must never block a compaction.
      logger.warn("orchestrator", "[compactForContext] agent focus lookup failed", {
        error: (err as Error)?.message,
      });
      customInstructions = buildCompactionCustomInstructions({ isSubSession, agentFocus: null });
    }

    // Round 9 (G11a): `generateCompactionSummary` (via `summarizeConversation`)
    // makes a tool-less auxiliary LLM call — the SAME quirk-prone shape as
    // `proposeCompaction` above (which already treats ANY failure as
    // non-fatal). This call had NO caller-side catch at all: measured live,
    // step-3.5-flash's `ToolCallMarkupLeakError` (the tool-markup guard fires
    // on every tool-less call, not just proposeCompaction's) propagated
    // straight out of this `await`, uncaught, all the way through
    // `compactForContext` and the sub-session's own turn — ending it
    // completely empty ("No assistant messages found to absorb"), raw
    // `<tool_call>` markup left on screen.
    //
    // Round 10 (G8 HIGH A): round 9's fix skipped compaction entirely on ANY
    // failure — safe for one bad turn, but the compact model is resolved
    // DETERMINISTICALLY (same tier lookup every time), so a PERSISTENT quirk
    // (this exact model always leaking markup on this exact session's
    // transcript shape) meant compaction would never succeed again for the
    // rest of that session: unbounded context growth toward a real provider
    // overflow, plus one wasted doomed network call every single turn. Fixed
    // with a bounded retry chain that always eventually succeeds:
    //   1. the compact model (unless already cooling down from a prior
    //      failure this session — see compaction-model-cooldown.ts);
    //   2. ONE retry with the session's OWN main model (`this.modelId`) —
    //      skipped when it IS the compact model already, since retrying the
    //      identical model/prompt would just reproduce the same failure;
    //   3. a deterministic, NO-LLM mechanical stub
    //      (`buildMechanicalCompactionStub`) that always succeeds and always
    //      shrinks the kept window exactly like a real summary would.
    // Whichever model fails is put on a per-session cooldown so a further
    // compaction attempt THIS session does not re-attempt a model already
    // known to be doomed — it goes straight to the next step in the chain.
    let summary: string;
    let compactUsage: CompactionUsage;
    let summaryModelId = compactModelId;
    let usedMechanicalSummary = false;
    const sessionIdForCooldown = this.session.id;

    const tryGenerateSummary = async (modelId: string) => {
      if (isCompactionModelCoolingDown(sessionIdForCooldown, modelId)) {
        throw new Error(`compaction model ${modelId} is cooling down after a recent failure this session`);
      }
      try {
        const result = await generateCompactionSummary(
          modelId,
          preparation,
          customInstructions,
          signal,
          this.getPromptCacheSessionId(),
        );
        // A success resets the backoff: the next failure starts at the base cooldown again.
        clearCompactionModelCooldown(sessionIdForCooldown, modelId);
        return result;
      } catch (err) {
        markCompactionModelCooldown(sessionIdForCooldown, modelId);
        // A summary REJECTED as empty/truncated was still billed (session
        // 4edc02516a92: 15 empty summaries, each at its output cap). Attribute
        // that waste to the model that spent it under the same `compaction`
        // source, so usage_events shows it instead of hiding it behind the
        // fallback that eventually succeeded. Provider throws carry zero.
        const billed = getBilledCompactionUsage(err);
        if (billed.promptTokens > 0 || billed.completionTokens > 0) {
          this.recordUsage(
            {
              inputTokens: billed.promptTokens,
              outputTokens: billed.completionTokens,
              cacheReadTokens: billed.cacheReadTokens,
              cacheCreationTokens: billed.cacheWriteTokens,
            },
            "compaction",
            modelId,
          );
          const failedProvider = detectProviderForModel(modelId);
          appendCostLog({
            ts: compactStartedAt,
            provider: failedProvider,
            model: modelId,
            estimatedUsd: projectCostUSD(failedProvider, modelId, billed.promptTokens, billed.completionTokens),
            callsite: "orchestrator.compaction.rejected",
            phase: "compaction",
            iteration: this._compactionStats.count + 1,
            actualInputTokens: billed.promptTokens,
            actualOutputTokens: billed.completionTokens,
            cachedInputTokens: billed.cacheReadTokens,
            cacheCreationTokens: billed.cacheWriteTokens,
            durationMs: Date.now() - compactStartedAt,
          }).catch((logErr: unknown) => {
            logger.warn("orchestrator", "[compactForContext] cost-log append for rejected summary failed", {
              modelId,
              error: (logErr as Error)?.message,
            });
          });
        }
        throw err;
      }
    };

    const logSummaryFailure = (stage: string, err: unknown): void => {
      const errMessage = err instanceof Error ? err.message : String(err);
      const errStack = err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined;
      logger.warn("orchestrator", `Compaction summary failure (${stage})`, { error: errMessage, stack: errStack });
    };

    try {
      const result = await tryGenerateSummary(compactModelId);
      summary = result.summary;
      compactUsage = result.usage;
    } catch (firstErr) {
      logSummaryFailure("compact model", firstErr);
      if (this.modelId !== compactModelId) {
        try {
          const result = await tryGenerateSummary(this.modelId);
          summary = result.summary;
          compactUsage = result.usage;
          summaryModelId = this.modelId;
          markProposerStalled(
            `Compaction fell back to the main model (${this.modelId}) after ${compactModelId} failed.`,
          );
        } catch (secondErr) {
          logSummaryFailure("main model fallback", secondErr);
          summary = buildMechanicalCompactionStub(preparation);
          compactUsage = { promptTokens: 0, completionTokens: 0 };
          usedMechanicalSummary = true;
          markProposerStalled(
            `Compaction summarizers failed (${compactModelId} and ${this.modelId}) — used a mechanical fallback (no LLM). Context still shrank.`,
          );
        }
      } else {
        summary = buildMechanicalCompactionStub(preparation);
        compactUsage = { promptTokens: 0, completionTokens: 0 };
        usedMechanicalSummary = true;
        markProposerStalled(
          `Compaction summarizer (${compactModelId}) failed — used a mechanical fallback (no LLM). Context still shrank.`,
        );
      }
    }

    // Record compaction usage in usage_events under a dedicated `compaction`
    // source. Previously this was cost-log-ONLY ("overhead, not user spend"),
    // which made compaction cost INVISIBLE to `usage forensics` — you could not
    // tell how much a bloated context (e.g. redundant reads) cost to compact.
    // Measurement-first: overhead must be attributable, not hidden. It has its
    // own source so it never inflates the `message` bucket.
    // Round 10: attribute usage/cost to whichever model actually produced the
    // summary (`summaryModelId` — the compact model, the main-model fallback,
    // or unchanged from `compactModelId` when the mechanical stub was used,
    // where `compactUsage` is zero anyway so the id barely matters).
    this.recordUsage(
      {
        inputTokens: compactUsage.promptTokens,
        outputTokens: compactUsage.completionTokens,
        cacheReadTokens: compactUsage.cacheReadTokens,
        cacheCreationTokens: compactUsage.cacheWriteTokens,
      },
      "compaction",
      summaryModelId,
    );
    const compactProvider = detectProviderForModel(summaryModelId);
    appendCostLog({
      ts: compactStartedAt,
      provider: compactProvider,
      model: summaryModelId,
      estimatedUsd: projectCostUSD(
        compactProvider,
        summaryModelId,
        compactUsage.promptTokens,
        compactUsage.completionTokens,
      ),
      callsite: "orchestrator.compaction",
      phase: "compaction",
      iteration: this._compactionStats.count + 1,
      actualInputTokens: compactUsage.promptTokens,
      actualOutputTokens: compactUsage.completionTokens,
      cachedInputTokens: compactUsage.cacheReadTokens,
      cacheCreationTokens: compactUsage.cacheWriteTokens,
      durationMs: Date.now() - compactStartedAt,
    }).catch((logErr: unknown) => {
      logger.warn("orchestrator", "[compactForContext] cost-log append for compaction failed", {
        modelId: summaryModelId,
        error: (logErr as Error)?.message,
      });
    });

    if (preparation.checkpointLedger) summary = reconcileCheckpointSummary(summary, preparation.checkpointLedger);

    // Highest seq the live view knew about; rows appended later (the working
    // receipt below, the next turns) are outside the persisted shrink spec.
    const throughSeq = getNextMessageSequence(this.session.id) - 1;
    const seqsBeforeCompaction = this.conversation.seqs().filter((seq): seq is number => seq !== null);
    const tailSeqs = [...verbatimTail]
      .map((m) => this.conversation.seqAt(this.conversation.indexOf(m)))
      .filter((seq): seq is number => seq !== null);
    appendCompaction(
      this.session.id,
      firstKeptSeq,
      summary,
      preparation.tokensBefore,
      workingReceipt && typeof workingReceipt.content === "string" ? workingReceipt.content : undefined,
    );

    // Re-inject pinned user messages that were about to be summarized away.
    // Pinned seqs that are still inside keptMessages don't need re-injection.
    const keptSeqSet = new Set(keptSeqs.filter((s): s is number => s !== null));
    const pinnedReinjections: ModelMessage[] = [];
    for (const seq of [...this._pinnedSeqs].sort((a, b) => a - b)) {
      if (keptSeqSet.has(seq)) continue;
      const idx = this.conversation.indexOfSeq(seq);
      if (idx < 0) {
        // Pinned seq no longer present (shouldn't happen, but stay defensive).
        this._pinnedSeqs.delete(seq);
        continue;
      }
      const original = this.conversation.view()[idx];
      if (!original || original.role !== "user") continue;
      const text = extractUserContent(original.content).trim();
      if (!text) continue;
      pinnedReinjections.push({
        role: "system",
        content: `[Pinned user message — kept verbatim across compaction]\n${text}`,
      });
    }

    // Round 3 (MEDIUM, G1-adjacent): the tagged SessionStart system message
    // (SESSION_START_SYSTEM_TAG — message-processor.ts) is NOT a "pinned
    // user message" — the mechanism just above only ever looks at
    // `role === "user"` — so compaction's kept-tail window had no reason to
    // preserve it. A tagged message that fell outside that window (the
    // ordinary case: it is injected once, at/near session start, so any
    // compaction far enough into a session summarizes it away like any
    // other old message) lost the exact tag string that is the ONLY thing
    // a later `--resume` can find-and-replace on — the resumed process then
    // injects a fresh briefing with no tagged copy left to replace, and the
    // round-2 G1 fix's own guarantee (exactly one tagged message) quietly
    // stopped holding for any session that had ever compacted. Carried
    // verbatim here, the same way a pinned user message is, right after the
    // compaction summary — see `reinjectTaggedSessionStartAcrossCompaction`'s
    // doc comment for the "already in the kept tail" no-duplicate case.
    const taggedSessionStartReinjection = reinjectTaggedSessionStartAcrossCompaction(
      this.conversation.view(),
      preparation.keptMessages,
    );

    // Host-carried live delegation state (session 4edc02516a92, compaction
    // id=343): placed right after the summary, independent of what the
    // summarizer chose to keep. See delegation-ledger.ts.
    const ledgerText = formatDelegationLedger(await this.loadCompactionDelegations());
    const delegationLedger = ledgerText ? createDelegationLedgerMessage(ledgerText) : null;

    // Host-built head messages are not persisted rows (seq null); kept messages keep
    // their seqs. Built as [message, seq] pairs and unzipped once, so a reorder of
    // the head cannot shift a seq onto the wrong message.
    const hostHead: ModelMessage[] = [
      createCompactionSummaryMessage(summary),
      ...(delegationLedger ? [delegationLedger] : []),
      ...(workingReceipt && !preparation.keptMessages.includes(workingReceipt) ? [workingReceipt] : []),
      ...(originalRequest ? [originalRequest] : []),
      ...(taggedSessionStartReinjection ? [taggedSessionStartReinjection] : []),
      ...pinnedReinjections,
    ];
    const rebuilt: Array<[ModelMessage, number | null]> = [
      ...hostHead.map((m): [ModelMessage, number | null] => [m, null]),
      ...preparation.keptMessages.map((m, i): [ModelMessage, number | null] => [m, keptSeqs[i] ?? null]),
    ];
    this.conversation.restore(
      rebuilt.map(([m]) => m),
      rebuilt.map(([, seq]) => seq),
    );

    // Size guarantee, independent of whether a summarizer worked: protections
    // choose which turns stay, never that their bulk stays (compaction-budget.ts
    // has the session c2fda568be6b evidence: 41 compactions, nearly all saved 0).
    const headCount = this.conversation.length - preparation.keptMessages.length;
    const windowRoom = contextWindow - settings.reserveTokens;
    const tailBudget = settings.keepRecentTokens * 3;
    const pinnedKept = new Set<ModelMessage>(
      this.conversation.view().filter((_, i) => {
        const seq = this.conversation.seqAt(i);
        return seq !== null && seq !== undefined && this._pinnedSeqs.has(seq);
      }),
    );
    const budget = enforceCompactionBudget(this.conversation.view(), {
      systemPrompt: system,
      softBudgetTokens: windowRoom > 0 ? Math.min(Math.floor(windowRoom * 0.5), tailBudget) : tailBudget,
      hardBudgetTokens: windowRoom > 0 ? Math.floor(windowRoom * 0.8) : 0,
      headCount,
      tail: verbatimTail,
      neverDrop: pinnedKept,
      persistArtifact: (toolCallId, toolName, fullContent) => recordArtifact(toolCallId, toolName, fullContent),
    });
    if (budget.level > 0) {
      this.conversation.rebuild(budget.messages, budget.sourceIndices);
      logger.file("info", "orchestrator", "[compaction] host budget pass shrank retained history", {
        level: budget.level,
        tokensBefore: budget.tokensBefore,
        tokensAfter: budget.tokensAfter,
        stubbedToolResults: budget.stubbedToolResults,
        strippedReasoningParts: budget.strippedReasoningParts,
        truncatedTexts: budget.truncatedTexts,
        droppedMessages: budget.droppedMessages,
      });
    }

    // Make the retained set durable. appendCompaction persisted only
    // first_kept_seq, so a reload brought back every row from there on
    // (c2fda568be6b: first_kept_seq stuck at 23, history re-inflated to 988k
    // tokens). The spec records which rows this view no longer holds and which
    // level of shrink applied; the canonical message rows stay untouched.
    try {
      const retainedSeqs = new Set(this.conversation.seqs().filter((seq): seq is number => seq !== null));
      const droppedSeqs = seqsBeforeCompaction.filter(
        (seq) => seq >= firstKeptSeq && !retainedSeqs.has(seq) && !this._pinnedSeqs.has(seq),
      );
      if (budget.level > 0 || droppedSeqs.length > 0) {
        const currentTurnIndex = this.conversation
          .view()
          .map((m) => m.role)
          .lastIndexOf("user");
        const currentTurnSeqs = this.conversation
          .seqs()
          .slice(Math.max(0, currentTurnIndex))
          .filter((seq): seq is number => seq !== null);
        const spec: PersistedShrinkSpec = {
          v: 1,
          throughSeq,
          level: budget.level,
          tailFromSeq: tailSeqs.length ? Math.min(...tailSeqs) : null,
          currentTurnFromSeq: currentTurnSeqs.length ? Math.min(...currentTurnSeqs) : throughSeq + 1,
          droppedRanges: toSeqRanges(droppedSeqs),
        };
        setLatestCompactionShrink(this.session.id, spec);
      }
    } catch (err) {
      // The live view is already bounded; only the reload loses the shrink.
      logger.warn("orchestrator", "[compaction] persisting the retained-set spec failed; reload will re-inflate", {
        sessionId: this.session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // EE anti-mù (Phase 1 of docs/ee-anti-mu-compaction-plan.md): immediately extract the fresh structured checkpoint summary
    // so pilContext / layer3 search / ee.query can recall exact prior ✔ DONE items + progress for the rest of this long session
    // (and sub-agents) even after further B3/B4 rewrites. Uses same client + fail-open pattern as promptStale above (1449).
    // Transcript is the summary itself (not full history) to keep it small and focused on task state.
    getDefaultEEClient()
      .extract(
        {
          transcript: `[Context checkpoint summary]\n${summary}`,
          projectPath: this.bash.getCwd(),
          meta: {
            source: "cli-compact-checkpoint",
            sessionId: this.session?.id ?? undefined,
            iteration: this._compactionStats.count + 1,
            tokensBefore: preparation.tokensBefore,
          },
        },
        AbortSignal.timeout(1500),
      )
      .catch((err: unknown) => {
        // Fail-open: the checkpoint is already persisted locally; EE recall is a bonus.
        logger.debug("orchestrator", "[compactForContext] EE checkpoint extract failed", {
          sessionId: this.session?.id,
          error: (err as Error)?.message,
        });
      });

    // Mark as surfaced for prompt-stale reconciliation (per plan Phase 1).
    updateLastSurfacedState([`compact-checkpoint-${this._compactionStats.count + 1}`]);

    // Track compaction stats — report the GROSS context reduction, NOT net-after-compact-cost.
    // Rationale: the compaction call's own prompt/completion tokens ARE already counted in
    // in_tokens/out_tokens/session_usd (updateStatusBar at line 986). Subtracting them here
    // would double-penalize: the user sees the real cost in the token counter AND sees
    // "0 saved" because compactCost >= grossSaved (the compact prompt is the full conversation).
    // grossSaved tells the user how many context tokens were reclaimed — a real benefit that
    // reduces subsequent turn costs.
    const tokensAfter = estimateConversationTokens(system, this.conversation.view());
    this._lastCompactionTokensAfter = tokensAfter;
    const saved = Math.max(0, preparation.tokensBefore - tokensAfter);
    const pct = preparation.tokensBefore > 0 ? ((saved / preparation.tokensBefore) * 100).toFixed(1) : "0.0";
    this._compactionStats.count++;
    this._compactionStats.totalSaved += saved;
    this.noteCacheCompaction();

    // Update status bar with current context size and compaction summary
    const fmtCompact = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));
    const modelSuffix = summaryModelId !== this.modelId ? ` via ${summaryModelId}` : "";
    const userMsgCount = this.conversation.view().filter((m) => m.role === "user").length;
    const isLongSession = this._compactionStats.count >= 3 || userMsgCount >= 200;
    const sessionHint = isLongSession ? " ⚠ long session — consider /clear" : "";
    const compactLabel = `${this._compactionStats.count} cmp, ${fmtCompact(this._compactionStats.totalSaved)} saved${modelSuffix}${sessionHint}`;
    statusBarStore.setState({ ctx_tokens: tokensAfter, compaction_summary: compactLabel });

    const postCompactInput: PostCompactHookInput = {
      hook_event_name: "PostCompact",
      trigger,
      session_id: this.session?.id,
      cwd: this.bash.getCwd(),
    };
    await this.fireHook(postCompactInput, signal).catch((err: unknown) => {
      logger.warn("orchestrator", "[compactForContext] PostCompact hook failed", {
        sessionId: this.session?.id,
        error: (err as Error)?.message,
      });
    });

    // Interaction log: compaction
    try {
      if (this.session) {
        logInteraction(this.session.id, "compaction", {
          data: {
            count: this._compactionStats.count,
            tokensBefore: preparation.tokensBefore,
            tokensAfter,
            saved,
            pct,
            isLongSession,
            summaryModel: usedMechanicalSummary ? null : summaryModelId,
            budgetLevel: budget.level,
            budgetStubbedToolResults: budget.stubbedToolResults,
            budgetStrippedReasoning: budget.strippedReasoningParts,
            budgetTruncatedTexts: budget.truncatedTexts,
            budgetDroppedMessages: budget.droppedMessages,
          },
        });
      }
    } catch (err) {
      // Fail-open: logInteraction is itself fail-open; this guards the data assembly.
      logger.warn("orchestrator", "[compactForContext] compaction interaction log failed", {
        sessionId: this.session?.id,
        error: (err as Error)?.message,
      });
    }

    this._compactedThisTurn = true;
    return true;
  }

  private async postTurnCompact(
    provider: LegacyProvider,
    system: string,
    contextWindow: number,
    signal: AbortSignal,
  ): Promise<void> {
    const log = (taken: boolean, reason: string, extra?: Record<string, unknown>): void => {
      appendDecisionLog({
        ts: Date.now(),
        sessionId: this.session?.id ?? null,
        kind: "post-turn-compact",
        taken,
        reason,
        meta: { contextWindow, ...extra },
      }).catch((err: unknown) => {
        logger.debug("orchestrator", "postTurnCompact: decision-log append failed", {
          sessionId: this.session?.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    };

    if (this._compactedThisTurn) return log(false, "already-compacted-this-turn");
    if (!isAutoCompactAfterTurnEnabled()) return log(false, "feature-disabled");
    const tokens = estimateConversationTokens(system, this.conversation.view());
    const thresholdPct = getAutoCompactThresholdPct();
    // Window-relative floor, then bound it by an absolute-token cap so a
    // large-window model (256K/1M) can't carry 80K+ of uncached tool-history
    // below 40% of its window and never trip compaction. min() leaves small
    // windows (128K → 51.2K < 80K floor) unchanged. absFloor=0 disables the cap.
    const windowFloor = Math.floor(contextWindow * thresholdPct);
    const absFloor = getAutoCompactAbsoluteFloorTokens(contextWindow);
    const effectiveFloor = absFloor > 0 ? Math.min(windowFloor, absFloor) : windowFloor;
    const minMeaningfulTokens = Math.max(POST_TURN_MIN_TOKENS, effectiveFloor);
    if (tokens < minMeaningfulTokens) {
      return log(false, `under-threshold (${tokens} < ${minMeaningfulTokens})`, {
        tokens,
        thresholdPct,
        minMeaningfulTokens,
        windowFloor,
        absFloor,
      });
    }
    const minNew = getAutoCompactMinNewTokens();
    if (isCompactionThrash(tokens, this._lastCompactionTokensAfter, minNew)) {
      return log(false, `anti-thrash (only ${tokens - (this._lastCompactionTokensAfter ?? 0)} new < ${minNew})`, {
        tokens,
        lastAfter: this._lastCompactionTokensAfter,
      });
    }
    log(true, `over-threshold (${tokens} >= ${minMeaningfulTokens})`, {
      tokens,
      thresholdPct,
      minMeaningfulTokens,
      windowFloor,
      absFloor,
    });
    await this.compactForContext(
      provider,
      system,
      contextWindow,
      signal,
      this.getCompactionSettings(contextWindow),
      true,
    ).catch((err) => logger.warn("orchestrator", "compaction failed", { error: err }));
  }

  // ========================================================================
  // Council system — delegated to CouncilManager (Phase 12.1-02)
  //
  // All council state + sub-call helpers (generate/research/prompt builders/
  // outcome parser/executor/candidate resolution) live in CouncilManager.
  // The thin facade below preserves the public API the UI + tests rely on
  // (respondToCouncilQuestion/Preflight + the internal _create*Responder
  // hooks used by orchestrator.agent.test.ts).
  // ========================================================================

  respondToCouncilQuestion(
    questionId: string,
    answer: string,
    questionText?: string,
  ): import("./council-manager.js").RespondToQuestionResult {
    return this.councilManager.respondToQuestion(questionId, answer, questionText);
  }

  respondToCouncilPreflight(preflightId: string, approved: boolean): void {
    this.councilManager.respondToPreflight(preflightId, approved);
  }

  // ========================================================================
  // Council v2 — Clarify → Confirm → Debate → Plan → Execute
  // ========================================================================

  async *runCouncilV2(
    topic: string,
    options?: {
      skipClarification?: boolean;
      infrastructure?: boolean;
      observer?: ProcessMessageObserver;
      userModelMessage?: ModelMessage;
      /**
       * Agent-convened run — forwarded into `RunCouncilOptions
       * .suppressPreDebateCards`: no human is at the composer, so the launch
       * card, the preflight approval and the mid-debate escalation card are all
       * suppressed rather than left to hang the tool call.
       */
      suppressPreDebateCards?: boolean;
      /**
       * Forwarded into `RunCouncilOptions.suppressPostDebate`: the CLI must not
       * hardcode what happens after the debate — the calling agent decides.
       * Set only by `convene_council` and the `runDebate` builtin. Both the
       * `/council` slash dispatch and auto-council leave it false so the
       * post-debate surface (and the planner/plan-review/post-plan-card path
       * behind it) actually runs (C2, 2026-08-06).
       */
      suppressPostDebate?: boolean;
      /** Detached advice jobs return synthesis to main and never start a follow-up work turn. */
      returnOnly?: boolean;
      /**
       * Gate A — caller-threaded out-of-repo ("external") scope, forwarded into
       * runCouncil's `RunCouncilOptions.externalTopic`. Set by the auto-council
       * caller (tool-engine) from the main turn's already-classified
       * `pilCtx.scopeKind` so runCouncil doesn't need a second self-classify
       * round-trip. Undefined falls through to runCouncil's own self-classify.
       */
      externalTopic?: boolean;
      /** Model-convened council must not reintroduce a foreground PIL wait. */
      skipPil?: boolean;
      /** Caller-owned final output format, independent of spec inference. */
      synthesisOutputContract?: string;
      /** R35 — explicit output language for a contract council (see council/contract-language.ts). */
      outputLanguage?: string;
      /** R35 — "fixed" marks a workflow contract council (RunCouncilOptions.languagePolicy). */
      languagePolicy?: "fixed";
      /** F6 — the plan author's model; RunCouncilOptions.planAuthorModelId keeps the critic stance off it. */
      planAuthorModelId?: string;
      /** Host collector for actually completed council tool calls. */
      onCouncilToolResult?: import("../council/types.js").CouncilToolEvidenceSink;
      onCouncilRecord?: import("../council/index.js").RunCouncilOptions["onCouncilRecord"];
      /** Cancellation of the SDK tool that owns a nested council. */
      abortSignal?: AbortSignal;
    },
  ): AsyncGenerator<StreamChunk, void, unknown> {
    yield* withTurnLogging(this, "runCouncilV2", this.runCouncilV2Core(topic, options));
  }

  private async *runCouncilV2Core(
    ...[topic, options]: Parameters<Agent["runCouncilV2"]>
  ): AsyncGenerator<StreamChunk, void, unknown> {
    // Detached councils enter here without processMessage's auth initialization:
    // without this, the constructor's API-key factory served the leader's
    // panel_select / evaluate / plan_debate (live probes: credit_balance_exhausted,
    // "Incorrect API key provided: oauth"). Idempotent for in-process callers.
    await this._initOAuthProvider();
    if (this.executionRole === "orchestrator" && !options?.infrastructure) {
      const receipt = await this.startCouncil({
        topic,
        reason: "User requested council",
        context: "",
        outputContract:
          options?.synthesisOutputContract ??
          "Return advice, unresolved questions, evidence and limitations. Do not implement or accept work.",
      });
      yield {
        type: receipt.success ? "content" : "error",
        content: receipt.output ?? receipt.error ?? "Council launch failed.",
      };
      yield { type: "done", content: "" };
      return;
    }
    const { runCouncil, buildNeutralPostCouncilContinuation, extractReadableSynthesis } = await import(
      "../council/index.js"
    );
    const { createCouncilLLM } = await import("../council/llm.js");
    const councilStats = { calls: 0, startMs: Date.now(), phases: [] as Array<{ name: string; durationMs: number }> };
    const llm = createCouncilLLM(
      this.bash,
      this.mode,
      this.session?.id,
      councilStats,
      options?.onCouncilToolResult,
      this.getPromptCacheSessionId(),
    );

    const processMessageFn = (message: string) => this.processMessage(message, options?.observer);

    // Ensure a turn-scoped AbortController exists so Esc → agent.abort() →
    // this.abortController.abort() actually cancels the council. Two entry points
    // reach here: the auto-council path runs INSIDE processMessage, which already
    // set this.abortController; the /council SLASH path calls runCouncilV2
    // directly with NONE set — so before this guard, pressing Esc during an
    // explicit /council run was a no-op (abort() hit a null controller) and the
    // multi-minute debate ran to completion regardless. Create one when absent
    // so the user-abort signal threads into every council generate/debate/
    // research call for BOTH entry points. Only tear down a controller we own.
    const ownsController = !this.abortController;
    if (ownsController) {
      this.abortController = new AbortController();
    }
    const controllerSignal = this.abortController?.signal;
    const signal = combineAbortSignals(controllerSignal, options?.abortSignal);

    // B1: Resolve a run directory so runCouncil persists decisions.lock.md after
    // synthesis. The auto-council/sprint paths get a runDir from their own flow
    // wiring, but the explicit /council SLASH path never did — so its outcome was
    // never written to disk (no audit trail, nothing for a later /ideal to read).
    // Reuse the session's active flow run; create one if the session never booted
    // a flow. Fail-open: a runDir-resolution error must not block the council.
    let runDir: string | undefined;
    try {
      const nodePath = await import("node:path");
      const flowDir = await ensureFlowDir(this.bash.getCwd());
      let runId = this._activeRunId ?? (await getActiveRunId(flowDir));
      if (!runId) {
        runId = (await createRun(flowDir)).id;
        await setActiveRunId(flowDir, runId);
        this._activeRunId = runId;
      }
      runDir = nodePath.join(flowDir, "runs", runId);
    } catch (err) {
      logger.error("router", "runDir resolution failed (decisions.lock will be skipped)", { error: err });
    }

    // Captures the post-debate action so we can auto-continue on
    // "continue_session" (user chose to keep working with the debate result).
    let chosenAction: string | undefined;

    // Clear the CouncilManager relay fields BEFORE the run, not after. Only
    // tool-engine's auto-council branch cleared them (read-then-null at
    // :851-861), so a `/council` slash run left `lastIntentKind` (and
    // `lastPostDebateAction`) set for the rest of the process — and the next
    // reader could not tell "this run locked nothing" from "the previous run
    // locked evaluation". Clearing here (not in `finally`) is deliberate: the
    // auto-council caller reads these AFTER draining this generator, so a
    // finally-clear would wipe the values it is waiting for.
    this.councilManager.setLastPostDebateAction(null);
    this.councilManager.setLastIntentKind(null);

    try {
      const gen = runCouncil(
        topic,
        this.modelId,
        this.conversation.view(),
        this.session?.id,
        llm,
        this.councilManager.createQuestionResponder(),
        this.councilManager.createPreflightResponder(),
        processMessageFn,
        {
          skipClarification: options?.skipClarification,
          userModelMessage: options?.userModelMessage,
          cwd: this.bash.getCwd(),
          councilStats, // NEW — share orchestrator's stats object with runCouncil (Phase 14 CQ-01)
          signal,
          // Agent-convened run — no human to answer the launch card, the
          // preflight approval or the mid-debate escalation card.
          suppressPreDebateCards: options?.suppressPreDebateCards,
          // Agent-convened run — suppress ALL hardcoded post-debate decision
          // surface; the agent decides what happens after the synthesis.
          suppressPostDebate: options?.suppressPostDebate,
          // Gate A — thread the caller's already-classified scope so runCouncil
          // doesn't pay for a second self-classify round-trip.
          externalTopic: options?.externalTopic,
          skipPil: options?.skipPil,
          synthesisOutputContract: options?.synthesisOutputContract,
          outputLanguage: options?.outputLanguage,
          languagePolicy: options?.languagePolicy,
          planAuthorModelId: options?.planAuthorModelId,
          onCouncilRecord: options?.onCouncilRecord,
          // When the Context Rail is active it carries leader/panel/cost as
          // ambient sidebar rows, so suppress the duplicate inline summary.
          suppressInlineMeta: isContextRailEnabled(),
          runDir, // B1 — persist decisions.lock.md for the /council slash path
          // #2 — isolated research bridge. Same StreamRunner sub-agent the /ideal
          // sprint-runner uses (runTaskRequest): a budget-capped, near-empty
          // explore child runs the debate's research phase so its multi-step tool
          // clutter never accretes into the council thread/context. Threads the
          // council abort signal so Esc cancels the research child too.
          // Relay the research child's per-tool activity to the SubagentStatus
          // surface so the transcript shows live "→ …" lines instead of going
          // silent while the isolated research sub-agent works.
          runIsolatedTask: (request) =>
            this.runTaskRequest(
              request,
              (detail) => {
                if (signal?.aborted) return;
                this.emitSubagentStatus({ agent: request.agent, description: request.description, detail });
              },
              signal,
            ).finally(() => this.emitSubagentStatus(null)),
          onPostDebateAction: (action) => {
            chosenAction = action;
            // Relay to the auto-council caller (tool-engine) so nested runs honor
            // the user's choice instead of always continuing.
            this.councilManager.setLastPostDebateAction(action);
          },
          onIntentLocked: (kind) => {
            // Relay the launch-card lock across the same seam as
            // onPostDebateAction, so the auto-council caller (tool-engine) can
            // resolve the run's authoritative kind instead of falling back to
            // the post-hoc synthesis regex.
            this.councilManager.setLastIntentKind(kind);
          },
        },
      );

      let result: IteratorResult<StreamChunk, string | null>;
      // Hold back runCouncil's terminal `done`. The /council slash consumer
      // (use-app-logic.tsx) does `for await (chunk of gen) { if (chunk.type ===
      // "done") break; }` — so forwarding runCouncil's end-of-debate `done`
      // strands THIS generator before the continue_session auto-continue below
      // ever runs (the generator is suspended at the yield and never resumes).
      // Swallow it here and re-emit our own `done` after the optional
      // continuation so the consumer terminates at the right boundary.
      let innerDoneSeen = false;
      do {
        result = await gen.next();
        if (!result.done && result.value) {
          if (result.value.type === "done") {
            innerDoneSeen = true;
            continue;
          }
          yield result.value;
        }
      } while (!result.done);

      // A cancelled tool must not commit a late council result to the main session.
      if (signal?.aborted) return;

      const synthesis = result.value;
      // Keep lastSynthesis FULL (the raw JSON is needed for output-kind detection
      // in the convene follow-up), but persist only the READABLE prose as the
      // assistant turn so the conversation history isn't a raw evaluation blob.
      this.councilManager.setLastSynthesis(synthesis);

      if (options?.userModelMessage && synthesis) {
        this.appendCompletedTurn(options.userModelMessage, [
          { role: "assistant", content: extractReadableSynthesis(synthesis) },
        ]);
      }

      // Keep working in THIS session when the chosen action calls for it
      // (continue_session → carry the conclusion; implement → execute action
      // items). postDebateContinuation is the single source of
      // truth shared with the auto-council caller (tool-engine). Re-entering
      // processMessage also writes real message rows, which is what makes the
      // session resumable (the /council slash path otherwise leaves no messages
      // and is filtered from the resume picker). Guarded by ownsController so it
      // fires ONLY on the top-level slash path, never when nested inside
      // processMessage (auto-council) or drained by the runDebate tool — those
      // callers manage their own continuation.
      // The neutral continuation is the fallback for a run whose post-debate
      // surface was SUPPRESSED (`suppressPostDebate` — convene_council /
      // runDebate): with no card there is no chosenAction, so the synthesis is
      // handed to a normal agent turn and the agent decides.
      //
      // C1/C2 (2026-08-06): when the post-debate surface DID run, `chosenAction`
      // is the terminal action runCouncil resolved (`execute_plan` — the gated
      // per-phase loop already ran inside runCouncil; `save_exit`; a refine /
      // follow-up already re-synthesized in there). Re-entering here on top of
      // that is the same double-implementation defect as C1, one layer up: the
      // phase loop would finish and then a full ungated turn would run on the
      // raw synthesis — including right after a verify HALT. So a resolved
      // action means: nothing more to start here.
      const councilResolvedNext = chosenAction !== undefined;
      const continuationPrompt =
        ownsController && synthesis && !councilResolvedNext && !options?.returnOnly
          ? buildNeutralPostCouncilContinuation(synthesis) || null
          : null;
      // REMOVED 2026-08-06 (C1/C2): the `chosenAction === "implement"` branch
      // that re-built the council decision in an isolated `runTaskRequest`
      // sub-agent (env `MUONROI_COUNCIL_ISOLATE_IMPL`). `implement` is no longer
      // relayed at all — runCouncil resolves it to `execute_plan` / `save_exit`
      // before firing `onPostDebateAction` — and any resolved action nulls
      // `continuationPrompt` above, so the branch was provably unreachable.
      // Implementation of a council conclusion now runs as the gated per-phase
      // loop INSIDE runCouncil (src/council/plan-execution.ts), one turn per
      // phase, each gated on that phase's own verify command. Keeping a second
      // implementation entry point alive "just in case" is exactly how C1
      // shipped, so it is deleted rather than left armed.
      if (continuationPrompt) {
        yield { type: "content", content: "\n[Continuing with the debate conclusion…]\n" };
        this.councilManager.setContinuation(true);
        try {
          // processMessage emits its own terminal `done`, which becomes the
          // consumer's break boundary — so the UI stops AFTER the continuation
          // turn, not before it.
          //
          // Guard the continuation with an idle+total watchdog: the per-chunk
          // stall watchdog only covers streamText byte flow, NOT a turn that
          // wedges inside a tool call (a `task` sub-agent or long `bash`).
          // Session 578b2eae7099 hung exactly there — the UI froze at "Council
          // working… elapsed 0s" with no rescue. On fire we abort the turn and
          // surface a toast instead of hanging forever.
          const { withTurnWatchdog, TurnStallError } = await import("./turn-watchdog.js");
          // Inside an `/ideal` run `totalMs` comes back 0 (guard disabled) while
          // `idleMs` is unchanged — see council-continuation-budget.ts.
          const { idleMs, totalMs } = getCouncilContinuationWatchdogMs();
          try {
            yield* withTurnWatchdog(this.processMessage(continuationPrompt, options?.observer), {
              idleMs,
              totalMs,
              label: "council continuation turn",
              // Defect A fix: this nested call used to wire ONLY
              // shouldSuppressFire (and only isInteractivePaused at that),
              // leaving it blind to the exact two progress signals the
              // sibling top-level watchdog (~4111-4116) relies on —
              // isToolActivityLive (an in-flight bash/task call) and
              // hasProgressSince (a provider request issued inside the
              // window that just elapsed). A council continuation re-enters
              // preStreamPhase (e.g. "flowGate"), whose leader-tier assessor
              // pings hasTurnProgressSince for its whole lifetime — without
              // this wiring that ping was invisible here and a healthy,
              // still-working continuation could be killed at idleMs even
              // though the sibling call guarantees it would not be.
              shouldSuppressFire: () => isInteractivePaused() || isToolActivityLive(),
              hasProgressSince: (sinceMs) => hasTurnProgressSince(sinceMs),
            });
          } catch (err) {
            if (err instanceof TurnStallError) {
              this.abortController?.abort(new DOMException(err.message, "TimeoutError"));
              yield { type: "error", content: `Council continuation stalled — ${err.message}` };
              yield { type: "done" };
            } else {
              throw err;
            }
          }
        } finally {
          this.councilManager.setContinuation(false);
        }
      } else if (innerDoneSeen) {
        // Non-continuation paths (save_exit, nested auto-council, sprint drain)
        // still need the terminal `done` the consumer expects.
        yield { type: "done" };
      }
    } finally {
      // A card abandoned mid-debate (turn aborted, or this generator unwound by
      // the turn watchdog's it.return()) never resolves, so its
      // beginInteractivePause() would leak and suppress the turn watchdog for the
      // rest of the process. Runs on every exit path — normal, throw, unwind.
      this.councilManager.releasePendingWaits();
      if (ownsController && this.abortController?.signal === controllerSignal) {
        this.abortController = null;
      }
    }
  }

  // ========================================================================
  // Product Ideal Loop (Phase 13) — mirror of runCouncilV2 wiring.
  // ========================================================================

  async *runProductLoopV1(
    payload: {
      subcommand: "start" | "status" | "resume" | "abort" | "ship" | "review";
      idea?: string;
      runId?: string;
      flags: {
        /** @deprecated Ignored — `/ideal` has no spend cap. */
        maxCost?: number;
        /** Sprint ceiling only when the user typed `--max-sprints N`; absent = none. */
        maxSprints?: number;
        doneThreshold: number;
        /** @deprecated Ignored — `/ideal` has no token budget. */
        budgetTokens?: number;
        stack?: string;
        noCustomerDebate?: boolean;
        noPriorContext?: boolean;
        forceCouncil?: boolean;
        mode?: "maintain" | "new";
        ghPr?: boolean;
      };
    },
    options?: {
      observer?: ProcessMessageObserver;
      userModelMessage?: ModelMessage;
    },
  ): AsyncGenerator<StreamChunk, void, unknown> {
    yield* withTurnLogging(this, "runProductLoopV1", this.runProductLoopV1Core(payload, options));
  }

  private async *runProductLoopV1Core(
    ...[payload, options]: Parameters<Agent["runProductLoopV1"]>
  ): AsyncGenerator<StreamChunk, void, unknown> {
    if (this.executionRole === "orchestrator") {
      // status/abort read or stop state the host already holds — answered here,
      // never forwarded to the model (see ideal-coordination.ts).
      if (payload.subcommand === "status") {
        yield { type: "content", content: await this.renderIdealCoordinationStatus() };
        yield { type: "done" };
        return;
      }
      if (payload.subcommand === "abort") {
        yield { type: "content", content: await this.abortIdealCoordination() };
        yield { type: "done" };
        return;
      }
      const goal = payload.idea?.trim();
      if (payload.subcommand === "start") {
        // Arming persists the record (with the autopilot state) in one write.
        const startHead = readHeadCommit(this.bash.getCwd());
        const run = await this.idealAutopilot.arm({
          goal: goal || "(the current conversation's goal)",
          startedAt: new Date().toISOString(),
          ...(startHead ? { baseCommit: startHead } : {}),
        });
        let saved = true;
        try {
          saved = this.readIdealRun()?.startedAt === run.startedAt;
        } catch (err) {
          logger.warn("orchestrator", "/ideal: run record unreadable after saving", { error: String(err) });
          saved = false;
        }
        if (!saved) {
          yield {
            type: "content",
            content:
              "Warning: the /ideal run record could not be saved; /ideal status and /ideal abort will not find this run after a restart.\n",
          };
        }
      } else if (payload.subcommand === "resume") {
        // The user re-authorises the run: a fresh budget window, the turn count carries on.
        let open: IdealCoordinationRun | null = null;
        try {
          open = this.readIdealRun();
        } catch (err) {
          logger.warn("orchestrator", "/ideal resume: run record unreadable; autopilot not re-armed", {
            error: String(err),
          });
        }
        if (open) await this.idealAutopilot.arm(open, open.autopilot);
      }
      let councilReceipt = "";
      if (payload.flags.forceCouncil) {
        const receipt = await this.startCouncil({
          topic: goal || `/ideal ${payload.subcommand}${payload.runId ? ` ${payload.runId}` : ""}`,
          reason: "User explicitly requested --force-council",
          context: JSON.stringify({ subcommand: payload.subcommand, runId: payload.runId, flags: payload.flags }),
          outputContract:
            "Return council advice with evidence, unresolved questions and limitations. Do not implement or accept work.",
        });
        councilReceipt = `\nCouncil launch receipt (consume its durable result; do not poll):\n${receipt.output ?? receipt.error ?? "Council launch failed."}\n`;
        yield {
          type: receipt.success ? "content" : "error",
          content: receipt.output ?? receipt.error ?? "Council launch failed.",
        };
      }
      // The host runs the loop (ideal-autopilot.ts): it starts the next turn while
      // the root goal is open, so this prompt states the task and the fact that the
      // host continues — it does not ask the model to keep going.
      let autopilotNote = "";
      try {
        if (this.readIdealRun()?.autopilot?.status === "running")
          autopilotNote =
            "\nHost autopilot is on: while the root goal is open the host starts your next turn itself; it stops when root_status=complete is accepted (needs a recorded flow_verify pass), at a budget limit, or when you ask the user.";
      } catch (err) {
        logger.warn("orchestrator", "/ideal: run record unreadable for the autopilot note", { error: String(err) });
      }
      yield* this.processMessage(
        `Coordinate the user's /ideal ${payload.subcommand} request using planning tools and explicit bounded workers, followed by independent review.\n` +
          `Request: ${JSON.stringify({ subcommand: payload.subcommand, runId: payload.runId, flags: payload.flags })}\n` +
          (goal
            ? `User goal (preserve its language and scope):\n${goal}`
            : "Use the current conversation's goal; ask the user only if it is missing.") +
          autopilotNote +
          councilReceipt,
        options?.observer,
        undefined,
        { idealAutopilotOwner: true },
      );
      return;
    }
    const { runProductLoop } = await import("../product-loop/index.js");
    const { createCouncilLLM } = await import("../council/llm.js");
    const { withCouncilSignal } = await import("../council/index.js");
    const nodePath = await import("node:path");

    // P0-4 remainder — make Esc reach a PENDING council on the `/ideal` path.
    // Re-arming `isProcessingRef` (use-app-logic.tsx) got the keypress as far as
    // `agent.abort()`, but abort() is `this.abortController?.abort()` (:882) and
    // the `/ideal` SLASH path never created one: unlike the auto-council path,
    // it does NOT run inside processMessage (which sets it at :4262) — the TUI
    // calls `agent.runProductLoopV1(payload)` directly. So `abort()` hit a null
    // controller and was a total no-op, and the two `runIsolatedTask` sites
    // below that already read `this.abortController?.signal` got `undefined`.
    // Identical defect and identical fix to `runCouncilV2` (:2183-2187); only
    // tear down a controller we own.
    const ownsController = !this.abortController;
    if (ownsController) {
      this.abortController = new AbortController();
    }
    const signal = this.abortController?.signal;

    const productStats = {
      calls: 0,
      startMs: Date.now(),
      phases: [] as Array<{ name: string; durationMs: number }>,
    };
    // Second half of the same defect: even WITH a controller, no product-loop
    // call site passes a signal — `llm.generate(...)` (loop-driver, sprint-
    // planner, done-gate, gather, backlog-builder, criteria-seed, cross-run-
    // memory, assumption-ledger), `runDebate(spec, config, ctx.llm)` with no
    // `config.signal` (loop-driver.ts:761 vs debate.ts:692) and the sprint-
    // planning `runCouncil` with no `options.signal` (sprint-runner.ts:821).
    // `withCouncilSignal` is the council's existing one-place injector for
    // exactly this; reuse it rather than threading a signal through ten
    // product-loop modules. `runCouncil` re-wraps with its own (undefined)
    // signal downstream, which is a no-op passthrough that keeps ours.
    const llm = withCouncilSignal(
      createCouncilLLM(this.bash, this.mode, this.session?.id, productStats, undefined, this.getPromptCacheSessionId()),
      signal,
    );
    // Autonomous-execution permission for the product loop. Both closures below
    // elevate through the SAME depth-counted pair — rationale, the live evidence
    // for it (impl turn wedging at tool_approval_request; the abandoned child
    // that outlives the sprint deadline) and why it must not be per-call
    // save/restore all live on `beginAutonomousElevation`. Keep it one
    // mechanism: fixing only one of these two sites leaves the leak alive across
    // the cross-site interleaving, which is the reachable one.
    const self = this;
    const processMessageFn = (m: string): AsyncGenerator<StreamChunk, void, unknown> =>
      (async function* () {
        self.beginAutonomousElevation();
        try {
          yield* self.processMessage(m, options?.observer);
        } finally {
          self.endAutonomousElevation();
        }
      })();
    // Isolated bounded task-runner bridge for the sprint implement stage: a fresh
    // child context (getSubAgentBudgetChars cap, independent compaction) that does
    // NOT inherit this turn's council-debate history — the root fix for the live
    // ctx-overflow wedge. Returns a compact ToolResult (absorbed, no parent bloat).
    // Same autonomous-permission elevation as the streamed path above.
    const runIsolatedTask = async (
      request: import("../types/index.js").TaskRequest,
      // N3 — per-call cancellation + activity relay. Without `abortSignal` the
      // sprint's total-elapsed deadline could only stop AWAITING the child; the
      // child itself kept streaming and billing (measured: 220s / 32 steps /
      // 29.8% of a run's spend after the run was declared dead).
      opts?: { abortSignal?: AbortSignal; onActivity?: (detail: string) => void },
    ) => {
      self.beginAutonomousElevation();
      try {
        // Live activity bridge: the isolated implement stage absorbs its own
        // stream (compact ToolResult only at the END), which left the main
        // panel silent for the whole stage. Relay per-tool activity through
        // the SubagentStatus channel the UI already renders (SubagentActivity
        // line + /ideal sprint status strip).
        return await this.runTaskRequest(
          request,
          (detail) => {
            if (this.abortController?.signal.aborted) return;
            self.emitSubagentStatus({ agent: request.agent, description: request.description, detail });
            opts?.onActivity?.(detail);
          },
          combineAbortSignals(this.abortController?.signal, opts?.abortSignal),
        );
      } finally {
        // Release the permission FIRST. `emitSubagentStatus` synchronously calls
        // externally-registered UI listeners (`subagentStatusListeners`) with no
        // guard, so one throwing listener propagates out of this `finally` — and
        // in the previous order that skipped the restore entirely, stranding the
        // session in `auto-edit` for the rest of its life. Clearing a status line
        // is cosmetic; dropping back out of an elevated permission mode is not,
        // so it must not be downstream of anything that can throw.
        self.endAutonomousElevation();
        self.emitSubagentStatus(null);
      }
    };
    // F7 — the flow dir belongs to the RUN, not to the tool cwd, which the bash
    // `cd` handler mutates permanently. See src/flow/run-root.ts.
    const flowDir = nodePath.join(runAnchoredStateRoot(this.bash.getCwd()), ".muonroi-flow");

    // P2.7 (LLM-first — no-regex routing): the work-depth tier that decides
    // /ideal's route is judged by the MODEL (the same depthTier the PIL Layer-1
    // classifier emits for chat turns), NOT by a keyword scorer. The old regex
    // `scoreComplexity` mis-tiered plainly-phrased heavy work — a "merge / vendor
    // / rename" refactor scored LOW because it lacked the FORCE_HIGH keywords —
    // which hot-pathed genuinely heavy tasks with zero interview/council. Only
    // meaningful for "start"; other subcommands ignore it.
    let complexity: "low" | "medium" | "high" | undefined;
    let needsClarification: boolean | undefined;
    let sufficiencyMissing: readonly import("../pil/layer1-intent.js").SufficiencyMissing[] | undefined;
    let routeForceCouncil = payload.flags.forceCouncil;
    if (payload.subcommand === "start" && payload.idea) {
      let depth: import("../pil/llm-classify.js").DepthTier = "standard";
      try {
        const { createLlmClassifier } = await import("../pil/llm-classify.js");
        const { probeRepoGrounding } = await import("../pil/repo-grounding-probe.js");
        const { getRepoStructureHints } = await import("../pil/repo-structure-hints.js");
        const classify = createLlmClassifier(this.modelId, {
          routeFastTier: true,
          // /ideal routing needs a reliable depth verdict; allow cross-provider
          // fallback so an agentic/no-fast-tier session model (e.g. xai) doesn't
          // strand the classify at fail-open. Bounded by CLASSIFY_TOTAL_BUDGET_MS.
          crossProviderFallback: true,
        });
        const res = await classify(payload.idea);
        if (res?.depthTier) {
          depth = res.depthTier;
        } else {
          // Same convention as PIL Layer 1: a null/garbled depth defaults to the
          // safe middle. Logged so a persistently-null classifier is diagnosable.
          console.error(
            `[ideal/route] model depth classify returned no depthTier — defaulting to "standard". idea=${JSON.stringify(payload.idea.slice(0, 80))}`,
          );
        }
        // LLM-first clarity signal — feeds the downstream interview as a hint.
        if (res?.needsClarification === true) needsClarification = true;

        // Design B — deterministic repo-grounding probe. Trigger on Layer-1
        // OUTPUT (ambiguity), NOT a prompt regex: run only when the verdict is
        // non-trivial (depth !== "quick") OR low-confidence, so a well-specified
        // trivial task still hot-paths on one cheap call. The probe itself is
        // deterministic (REPO_DEEP_MAP index + bounded on-disk reads, no LLM).
        // Once it runs its MEASURED facts drive routing — confidence is
        // trigger-only and can no longer override grounding.
        const lowConfidence = (res?.confidence ?? 1) < 0.7;
        if (depth !== "quick" || lowConfidence) {
          try {
            const hints = getRepoStructureHints(process.cwd());
            const probe = probeRepoGrounding(payload.idea, hints, { cwd: process.cwd() });
            if (probe.ran) {
              // Invariant: probe ran AND zero matched files, or a symbol
              // collision → route INTO Council (the arbiter). Never direct-
              // dispatch from weak grounding.
              if (probe.groundingUncertainty) {
                needsClarification = true;
                depth = depth === "quick" ? "standard" : depth;
              }
              // Measured size escalation: a large grounded surface routes heavy
              // regardless of the sentence-level classify verdict.
              if (probe.bucket === "large") depth = "heavy";
              console.error(
                `[ideal/route] grounding probe: files=${probe.matchedFiles} loc=${probe.totalLoc} ` +
                  `dirs=${probe.matchedDirs} collision=${probe.collision} bucket=${probe.bucket} ` +
                  `uncertainty=${probe.groundingUncertainty} → depth=${depth}`,
              );
            }
          } catch (err) {
            // Fail-open: a probe hiccup must never block /ideal (No-Silent-Catch).
            console.error(`[ideal/route] grounding probe failed, ignoring: ${(err as Error)?.message}`);
          }
        }
      } catch (err) {
        // Fail-open: never block /ideal on a classify hiccup (No-Silent-Catch).
        console.error(`[ideal/route] depth classify failed, defaulting to "standard": ${(err as Error)?.message}`);
      }

      // Council routing gate (model-signal, no hardcoded depth→council table).
      //
      // History: /ideal used to force Council UNCONDITIONALLY because the cheap
      // classify was too noisy to gate on — the SAME architectural prompt scored
      // `heavy` on one run and `standard` the next, so routing flip-flopped. That
      // noise was root-caused (2026-07-15, harness-measured): the session model
      // could be an agentic model (e.g. grok-composer) that ignores the terse
      // 8-word classify contract and emits task-planning prose → null → fail-open
      // "standard"; and stream errors were swallowed into the same null. Both are
      // now fixed in llm-classify.ts (cross-provider route to a keyed instruction-
      // follower + No-Silent-Catch error surfacing), so the depth/clarity signal
      // is reliable enough to gate on.
      //
      // Gate: only a genuinely TRIVIAL /ideal — the model says depth=quick AND
      // not-underspecified — skips Council and takes the product-loop hot-path
      // (single sprint, no debate; index.ts complexity==="low" branch). Anything
      // else (standard, heavy, or any underspecified request) still runs the full
      // Council/loop-driver pipeline: scan source → adaptive interview → leader-
      // tier assessment + debate AFTER scope is understood. When the model is
      // uncertain (null depth → "medium") it routes INTO Council, the arbiter —
      // never a hardcoded default. Explicit `--maintain` still opts out entirely.
      complexity = depth === "heavy" ? "high" : depth === "quick" ? "low" : "medium";
      sufficiencyMissing = undefined;
      if (payload.flags.mode !== "maintain") {
        const trivial = depth === "quick" && needsClarification !== true;
        if (!trivial) routeForceCouncil = true;
      }
    }

    // Feature A — conversation handoff. When the user discussed a topic in chat
    // and then ran `/ideal <vague reference>` (or entered ideal via NL/tool),
    // capture a recent-turns summary and ride it on a separate channel into the
    // loop so the clarifier + council debate inherit the discussion. The idea
    // stays the user's literal text (payload.idea). Only meaningful for "start".
    const conversationContext =
      payload.subcommand === "start" && isIdealConversationHandoffEnabled()
        ? (this._buildRecentTurnsSummary() ?? undefined)
        : undefined;

    // The run-scoped "no limits" switch (src/utils/ideal-run-scope.ts). Every
    // resumption of the product loop — and everything it reaches through
    // processMessageFn, runIsolatedTask and the council LLM — runs inside the
    // scope. This method's own `for await` below does not, so neither does the
    // TUI that drives it, nor any chat turn it starts concurrently or afterwards.
    const gen = scopeGeneratorToIdealRun(
      runProductLoop({
        subcommand: payload.subcommand,
        idea: payload.idea ?? "",
        runId: payload.runId,
        flowDir,
        sessionModelId: this.modelId,
        llm,
        // No maxCost / budgetTokens: `/ideal` has no spend cap and no token budget
        // (user decision). maxSprints is set only when the user typed it.
        flags: {
          maxSprints: payload.flags.maxSprints,
          doneThreshold: payload.flags.doneThreshold,
          stack: payload.flags.stack,
          forceCouncil: routeForceCouncil,
        },
        respondToQuestion: this.councilManager.createQuestionResponder(),
        respondToPreflight: this.councilManager.createPreflightResponder(),
        cwd: this.bash.getCwd(),
        processMessageFn,
        runIsolatedTask,
        // Mode C — wire verify-recipe detector so runProductLoop auto-detect can probe cwd.
        detectVerifyRecipe: () => this.detectVerifyRecipe(),
        skipPriorContext: payload.flags.noPriorContext === true,
        conversationContext,
        complexity,
        needsClarification,
        sufficiencyMissing,
        // Mode C explicit override + gh pr create opt-in (see .planning/MAINTAIN-MODE.md).
        mode: payload.flags.mode,
        ghPr: payload.flags.ghPr === true,
        // Chat session id — used as the FK key for interaction_logs telemetry.
        // The /ideal runId is NOT a sessions.id and would silently fail FK insert.
        sessionId: this.session?.id,
        // S4 — the SAME controller that already gates `runIsolatedTask` (via
        // `combineAbortSignals` above) and this method's own `for await`
        // teardown below. Threaded into DriverContext so the sprint-level
        // verify-fix loop can check `.aborted` directly instead of only
        // learning about an abort indirectly through a failed isolated call.
        abortSignal: signal,
      } as Parameters<typeof runProductLoop>[0]),
      `ideal:${payload.subcommand}`,
    );

    try {
      for await (const chunk of gen) {
        yield chunk;
        // Hard-stop guard, same shape as runCouncil's `userAborted()` phase
        // check (council/index.ts). Aborting the in-flight model call is not by
        // itself enough to end the turn: every product-loop phase wraps its work
        // in fail-open try/catch (e.g. the debate retry at loop-driver.ts:1119),
        // so a swallowed AbortError would let the loop march into the NEXT phase
        // and keep spending. Breaking here unwinds `gen` via its `return()`, so
        // the TUI's own `for await` ends and the turn is actually cancelled.
        // Latency is bounded by one in-flight sub-call.
        if (signal?.aborted) break;
      }
    } finally {
      // Release the controller we created above so the next turn starts clean.
      // Guarded on ownsController + identity so an abort during a nested run
      // cannot null out a controller that belongs to an enclosing processMessage
      // turn. Mirrors runCouncilV2 (:2405-2407).
      if (ownsController && this.abortController?.signal === signal) {
        this.abortController = null;
      }
      // Same invariant runCouncilV2 already enforces (:2404). `/ideal` uses the
      // SAME `createQuestionResponder` / `createPreflightResponder` closures, and
      // those bracket every open card with `beginInteractivePause()`. A card
      // abandoned mid-run — the user hits Esc, the UI breaks out of its
      // `for await` (which unwinds this generator via `gen.return()`), or the
      // run throws while a card is open — never resolves, so its pause would
      // leak. `pauseDepth` is process-global, so ONE leak permanently disarms
      // `shouldSuppressFire` for the top-level turn watchdog (:3568) and the
      // provider stall watchdog (tool-engine.ts:1977) for every LATER chat turn
      // in the process. Runs on every exit path — normal, throw, unwind.
      this.councilManager.releasePendingWaits();
    }
  }

  // ========================================================================
  // Legacy council — kept for backward compatibility, will be removed
  // ========================================================================

  async *runCouncilRound(
    topic: string,
    _observer?: ProcessMessageObserver,
    rounds?: number,
    userModelMessage?: ModelMessage,
  ): AsyncGenerator<StreamChunk, void, unknown> {
    yield* withTurnLogging(
      this,
      "runCouncilRound",
      this.runCouncilRoundCore(topic, _observer, rounds, userModelMessage),
    );
  }

  private async *runCouncilRoundCore(
    ...[topic, _observer, rounds, userModelMessage]: Parameters<Agent["runCouncilRound"]>
  ): AsyncGenerator<StreamChunk, void, unknown> {
    const maxRounds = rounds ?? getCouncilRounds();
    const ALL_ROLES: ModelRole[] = ["implement", "verify", "research"];
    this.councilManager.resetStats(Date.now());

    // Resolve council participants: same-provider by default, multi-provider only when configured
    const candidates: Array<{ role: ModelRole; model: string }> = [];
    const configuredRoleModels = getRoleModels();
    const hasExplicitMultiProvider = this.councilManager.hasMultiProviderConfig(configuredRoleModels);

    if (hasExplicitMultiProvider && isCouncilMultiProviderPreferred()) {
      // Multi-provider path: use explicitly configured role models across providers
      for (const role of ALL_ROLES) {
        const modelId = getRoleModel(role);
        if (!modelId) continue;
        const provider = detectProviderForModel(modelId);
        if (isProviderDisabled(provider as ProviderId)) continue;
        const canReach = await loadKeyForProvider(provider)
          .then(() => true)
          .catch(() => false);
        if (canReach) candidates.push({ role, model: modelId });
      }
      if (candidates.length >= 2) {
        const providers = new Set(candidates.map((c) => detectProviderForModel(c.model)));
        yield {
          type: "content",
          content: `\n[Multi-provider mode: ${candidates.length} roles across ${providers.size} provider(s)]\n`,
        };
      }
    }

    // Default: same-provider mode — pick diverse models from the session's provider
    if (candidates.length < 2) {
      const mainProviderId = detectProviderForModel(this.modelId);
      // Skip same-provider resolution if the session's provider is disabled
      if (!isProviderDisabled(mainProviderId as ProviderId)) {
        const sameCandidates = await this.councilManager.resolveSameProviderCandidates(mainProviderId, ALL_ROLES);
        if (sameCandidates.length >= 2) {
          candidates.length = 0;
          candidates.push(...sameCandidates);
          const uniqueModels = new Set(sameCandidates.map((c) => c.model));
          yield {
            type: "content",
            content: `\n[Same-provider mode: ${uniqueModels.size} ${mainProviderId} model(s) for ${sameCandidates.length} roles]\n`,
          };
        }
      }
    }

    // Final fallback: use main model for all roles
    if (candidates.length < 2) {
      const mainProviderId = detectProviderForModel(this.modelId);
      const mainDisabled = isProviderDisabled(mainProviderId as ProviderId);
      const mainCanReach =
        !mainDisabled &&
        (await loadKeyForProvider(mainProviderId)
          .then(() => true)
          .catch(() => false));
      if (mainCanReach) {
        candidates.length = 0;
        for (const role of ALL_ROLES) {
          candidates.push({ role, model: this.modelId });
        }
        yield {
          type: "content",
          content: `\n[Fallback: using \x1b[36m${this.modelId}\x1b[0m for all roles]\n`,
        };
      }
    }

    if (candidates.length < 2) {
      yield {
        type: "content",
        content: "\nNo reachable provider. Check API keys in user-settings.json or environment.\n",
      };
      yield { type: "done" };
      return;
    }

    // Build conversation context for all participants
    const conversationContext = this.councilManager.buildContext();

    // ── Phase 0: Research — gather facts from codebase before discussion ──
    const p0Start = Date.now();
    yield { type: "content", content: `\n## Phase 0 — Codebase Research\n` };

    // Find the research candidate (prefer configured research role, fallback to first available)
    const researchCandidate = candidates.find((c) => c.role === "research") ?? candidates[0];
    yield { type: "content", content: `\n### \x1b[35m[research]\x1b[0m ${researchCandidate.model}\n` };

    const researchFindings = await this.councilManager.research(researchCandidate.model, topic, conversationContext);
    yield { type: "content", content: `${researchFindings}\n` };
    yield { type: "content", content: `\n> Phase 0: ${((Date.now() - p0Start) / 1000).toFixed(1)}s\n` };

    // Inject research findings into conversation context for subsequent phases
    const enrichedContext = conversationContext
      ? `${conversationContext}\n\n---\n\n## Research Findings (Phase 0)\n${researchFindings}`
      : `## Research Findings (Phase 0)\n${researchFindings}`;

    // ── Phase 1: Parallel opening statements ──
    const p1Start = Date.now();
    yield { type: "content", content: "\n## Phase 1 — Opening Analysis\n" };

    const openingPromises = candidates.map(({ role, model }) => {
      const { system, prompt } = this.councilManager.buildDiscussPrompt("open", {
        speakerRole: role,
        partnerRole: candidates.find((c) => c.role !== role)?.role ?? "colleague",
        topic,
        conversationContext: enrichedContext,
      });
      return this.councilManager
        .generate(model, system, prompt)
        .then((text) => ({ role, model, position: text, error: null as string | null }))
        .catch((err: unknown) => ({
          role,
          model,
          position: "",
          error: err instanceof Error ? err.message : String(err),
        }));
    });

    const openings = await Promise.all(openingPromises);
    const active: Array<{ role: ModelRole; model: string; position: string }> = [];

    for (const o of openings) {
      const roleColor = COUNCIL_ROLE_COLORS[o.role] ?? "";
      yield { type: "content", content: `\n### ${roleColor}[${o.role}]${COUNCIL_COLOR_RESET} ${o.model}\n` };
      if (o.error) {
        yield { type: "content", content: `[Error: ${o.error}]\n` };
      } else {
        active.push({ role: o.role, model: o.model, position: o.position });
        const bgColor = COUNCIL_COLOR_BG[o.role] ?? "";
        yield { type: "content", content: `${bgColor} ${o.role.toUpperCase()} ${COUNCIL_COLOR_RESET} ${o.position}\n` };
      }
    }

    yield {
      type: "content",
      content: `\n> Phase 1: ${active.length} participants, ${((Date.now() - p1Start) / 1000).toFixed(1)}s (parallel)\n`,
    };

    if (active.length < 2) {
      yield { type: "content", content: "\nNot enough successful openings for discussion.\n" };
      yield { type: "done" };
      return;
    }

    // ── Phase 2: Discussion rounds with parallel pair debates ──
    const exchangeLogs: Map<string, string[]> = new Map();
    const pairConverged: Map<string, boolean> = new Map();
    let runningSummary = "";

    for (let round = 1; round <= maxRounds; round++) {
      const p2Start = Date.now();
      yield { type: "content", content: `\n## Phase 2 — Discussion Round ${round}/${maxRounds}\n` };

      // Build independent pairs
      const pairs: Array<{ a: (typeof active)[0]; b: (typeof active)[0]; key: string }> = [];
      for (let i = 0; i < active.length; i++) {
        const a = active[i];
        const b = active[(i + 1) % active.length];
        const key = `${a.role}<>${b.role}`;
        if (pairConverged.get(key)) continue;
        if (!exchangeLogs.has(key)) exchangeLogs.set(key, []);
        pairs.push({ a, b, key });
      }

      if (pairs.length === 0) break;

      // Run pair debates in parallel
      const pairResults = await Promise.all(
        pairs.map(async ({ a, b, key }) => {
          const log = exchangeLogs.get(key)!;
          const chunks: Array<{ label: string; text: string }> = [];

          try {
            let aResponse: string;
            let bResponse: string;

            if (round === 1) {
              const aPrompt = this.councilManager.buildDiscussPrompt("respond", {
                speakerRole: a.role,
                partnerRole: b.role,
                topic,
                speakerPosition: a.position,
                partnerPosition: b.position,
                conversationContext: enrichedContext,
              });
              aResponse = await this.councilManager.generate(a.model, aPrompt.system, aPrompt.prompt);
              log.push(`[${a.role}]: ${aResponse}`);
              chunks.push({ label: `[${a.role}] → [${b.role}]`, text: aResponse });

              const bPrompt = this.councilManager.buildDiscussPrompt("respond", {
                speakerRole: b.role,
                partnerRole: a.role,
                topic,
                speakerPosition: b.position,
                partnerPosition: aResponse,
                conversationContext: enrichedContext,
              });
              bResponse = await this.councilManager.generate(b.model, bPrompt.system, bPrompt.prompt);
              log.push(`[${b.role}]: ${bResponse}`);
              chunks.push({ label: `[${b.role}] → [${a.role}]`, text: bResponse });
            } else {
              const historyText = log.join("\n\n");
              const aPrompt = this.councilManager.buildDiscussPrompt("followup", {
                speakerRole: a.role,
                partnerRole: b.role,
                topic,
                partnerPosition: b.position,
                exchangeHistory: historyText,
                round,
                conversationContext: enrichedContext,
                runningSummary,
              });
              aResponse = await this.councilManager.generate(a.model, aPrompt.system, aPrompt.prompt, 1024);
              log.push(`[${a.role}] (round ${round}): ${aResponse}`);
              chunks.push({ label: `[${a.role}] → [${b.role}]`, text: aResponse });

              const bPrompt = this.councilManager.buildDiscussPrompt("followup", {
                speakerRole: b.role,
                partnerRole: a.role,
                topic,
                partnerPosition: aResponse,
                exchangeHistory: historyText,
                round,
                conversationContext: enrichedContext,
                runningSummary,
              });
              bResponse = await this.councilManager.generate(b.model, bPrompt.system, bPrompt.prompt, 1024);
              log.push(`[${b.role}] (round ${round}): ${bResponse}`);
              chunks.push({ label: `[${b.role}] → [${a.role}]`, text: bResponse });
            }

            b.position = bResponse;
            a.position = aResponse;

            // Convergence check
            const convPrompt = this.councilManager.buildDiscussPrompt("convergence-check", {
              speakerRole: a.role,
              partnerRole: b.role,
              topic,
              exchangeHistory: log.slice(-4).join("\n\n"),
              conversationContext: enrichedContext,
            });
            let converged = false;
            let convReason = "";
            try {
              const raw = await this.councilManager.generate(a.model, convPrompt.system, convPrompt.prompt, 256);
              const match = raw.match(/\{[\s\S]*\}/);
              if (match) {
                const parsed = JSON.parse(match[0]) as { converged?: boolean; reason?: string };
                converged = parsed.converged === true;
                convReason = parsed.reason ?? "";
              }
            } catch {
              /* not converged */
            }

            return { key, chunks, converged, convReason, error: null as string | null };
          } catch (err: unknown) {
            return {
              key,
              chunks,
              converged: false,
              convReason: "",
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );

      // Emit results (sequential yield — maintains readable order)
      let allConverged = true;
      for (const pr of pairResults) {
        for (const chunk of pr.chunks) {
          const labelParts = chunk.label.match(/\[(\w+)\] → \[(\w+)\]/);
          let coloredLabel = chunk.label;
          if (labelParts) {
            const fromColor = COUNCIL_ROLE_COLORS[labelParts[1]] ?? "";
            const toColor = COUNCIL_ROLE_COLORS[labelParts[2]] ?? "";
            coloredLabel = `${fromColor}[${labelParts[1]}]${COUNCIL_COLOR_RESET} → ${toColor}[${labelParts[2]}]${COUNCIL_COLOR_RESET}`;
          }
          yield { type: "content", content: `\n### ${coloredLabel}\n${chunk.text}\n` };
        }
        if (pr.error) {
          yield { type: "content", content: `[Discussion error: ${pr.error}]\n` };
          allConverged = false;
        } else if (pr.converged) {
          pairConverged.set(pr.key, true);
          yield { type: "content", content: `\n> ✓ ${pr.key.replace("<>", " ↔ ")} converged: ${pr.convReason}\n` };
        } else {
          allConverged = false;
        }
      }

      yield {
        type: "content",
        content: `\n> Round ${round}: ${((Date.now() - p2Start) / 1000).toFixed(1)}s (${pairs.length} pairs parallel)\n`,
      };

      if (allConverged) {
        yield { type: "content", content: `\n> All pairs converged at round ${round}. Moving to synthesis.\n` };
        break;
      }

      // Generate inter-round summary for next round's focus
      if (round < maxRounds) {
        try {
          runningSummary = await this.councilManager.generateRoundSummary(exchangeLogs, topic, round, active[0].model);
          yield {
            type: "content",
            content: `\n> **Discussion state:** ${runningSummary
              .split("\n")
              .filter((l) => l.trim())
              .slice(0, 3)
              .join(" | ")}\n`,
          };
        } catch {
          // Non-critical — continue without summary
        }
      }
    }

    // ── Phase 3: Leader synthesis ──
    const p3Start = Date.now();
    yield { type: "content", content: "\n## Phase 3 — Leader Synthesis\n" };

    const leaderModelId = getRoleModel("leader") ?? this.modelId;
    yield { type: "content", content: `\n### \x1b[32m[leader]\x1b[0m ${leaderModelId}\n` };

    const allExchanges = [...exchangeLogs.entries()]
      .map(([pair, log]) => `### Discussion: ${pair}\n${log.join("\n\n")}`)
      .join("\n\n---\n\n");

    const finalPositions = active.map((p) => `**${p.role}** (${p.model}): ${p.position.slice(0, 500)}...`).join("\n\n");

    let synthesisText = "";
    try {
      synthesisText = await this.councilManager.generate(
        leaderModelId,
        "You are the team lead. Multiple specialists just had a structured discussion about a topic.\n\n" +
          "Output TWO parts separated by the exact line `---READABLE---`:\n\n" +
          "**Part 1: JSON** — a single JSON object:\n" +
          "```\n" +
          '{ "type": "decision"|"action_items"|"plan_update"|"resolve_question",\n' +
          '  "summary": "1-2 sentence executive summary",\n' +
          '  "agreed": ["point 1", "point 2"],\n' +
          '  "tradeoffs": ["trade-off 1"],\n' +
          '  "recommendation": "Your decisive recommendation",\n' +
          '  "actionItems": ["step 1", "step 2"],\n' +
          '  "planUpdate": "paragraph for plan update (only if type=plan_update)",\n' +
          '  "resolvedQuestion": {"question": "...", "answer": "..."} }\n' +
          "```\n" +
          "Choose type: decision (general), action_items (concrete steps), plan_update (modify active plan), resolve_question (answer a specific question).\n\n" +
          "**Part 2: Human-readable** — after `---READABLE---`, write the synthesis in markdown:\n" +
          "## AGREED\n## TRADE-OFFS\n## RECOMMENDATION\n## NEXT STEPS\n\n" +
          "Be decisive. Output Part 1 JSON first, then ---READABLE---, then Part 2.",
        `Topic: ${topic}\n\nFinal positions:\n${finalPositions}\n\nFull discussion:\n${allExchanges}`,
        4096,
      );

      // Display human-readable part
      const readablePart = synthesisText.includes("---READABLE---")
        ? synthesisText.split("---READABLE---")[1]?.trim()
        : synthesisText;
      yield { type: "content", content: `${readablePart || synthesisText}\n` };

      // Parse structured outcome and execute actions
      const structuredOutcome = this.councilManager.parseOutcome(synthesisText, topic);
      if (structuredOutcome) {
        yield* this.councilManager.executeOutcome(structuredOutcome, topic);
        if (this.session) {
          try {
            appendSystemMessage(this.session.id, `[Council Outcome]\n${JSON.stringify(structuredOutcome)}`);
          } catch {
            /* non-critical */
          }
        }
      } else {
        // Fallback: store text-only outcome (backward compatible)
        if (this.session) {
          try {
            appendSystemMessage(this.session.id, `[Council Outcome]\nTopic: ${topic}\n${synthesisText.slice(0, 2000)}`);
          } catch {
            /* non-critical */
          }
        }
      }
    } catch (err: unknown) {
      yield { type: "content", content: `[Synthesis error: ${err instanceof Error ? err.message : err}]\n` };
    }

    // ── Stats + Memory ──
    const councilStats = this.councilManager.stats;
    const totalMs = Date.now() - councilStats.startMs;
    yield {
      type: "content",
      content:
        `\n---\n` +
        `> Council stats: ${councilStats.calls} API calls, ${(totalMs / 1000).toFixed(1)}s total, ` +
        `${active.length} participants, synthesis ${((Date.now() - p3Start) / 1000).toFixed(1)}s\n`,
    };

    // Save council result to session for memory across conversations
    if (this.session && this.sessionStore) {
      const councilRecord = {
        topic,
        participants: active.map((a) => ({ role: a.role, model: a.model })),
        finalPositions: active.map((a) => ({ role: a.role, position: a.position.slice(0, 1000) })),
        synthesis: synthesisText.slice(0, 2000),
        convergedPairs: [...pairConverged.entries()].filter(([, v]) => v).map(([k]) => k),
        stats: { calls: councilStats.calls, durationMs: totalMs },
        timestamp: new Date().toISOString(),
      };
      try {
        appendSystemMessage(this.session.id, `[Council Memory] ${JSON.stringify(councilRecord)}`);
      } catch {
        /* non-critical */
      }
    }

    // Store council output as assistant message so the conversation history
    // stays valid (user→assistant alternation required by most APIs).
    const councilResponse = synthesisText || "[Council completed — see discussion above]";
    if (userModelMessage) {
      this.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: councilResponse }]);
    }
    this.councilManager.setLastSynthesis(councilResponse);

    yield { type: "done" };
  }

  // ========================================================================
  // processMessageBatchTurn — batch API message processing loop.
  // Body extracted into BatchTurnRunner (Phase 12.5). Thin wrapper preserved
  // so MessageProcessorDeps' `processMessageBatchTurn` callback continues to
  // dispatch through `Agent.processMessageBatchTurn` unchanged.
  // ========================================================================

  private async *processMessageBatchTurn(args: {
    userModelMessage: ModelMessage;
    userEnrichedMessage: ModelMessage;
    observer?: ProcessMessageObserver;
    provider: LegacyProvider;
    subagents: unknown[];
    system: string;
    runtime: ReturnType<typeof resolveModelRuntime>;
    modelInfo: ReturnType<typeof getModelInfo>;
    signal: AbortSignal;
  }): AsyncGenerator<StreamChunk, void, unknown> {
    const runner = new BatchTurnRunner(this._buildBatchTurnRunnerDeps());
    yield* runner.run(args);
  }

  /**
   * Build the DI surface BatchTurnRunner (Phase 12.5) needs to reach back
   * into Agent state without holding a circular reference. Callback names
   * align with `MessageProcessorDeps` where the signature matches so a
   * future `TurnRunnerDepsBase` hoist is mechanical. Built per call —
   * allocation cost is negligible against the batch polling spend.
   */
  private _buildBatchTurnRunnerDeps(): BatchTurnRunnerDeps {
    const self = this;
    return {
      get executionRole() {
        return self.executionRole;
      },
      get planReviewBudget() {
        return self.requestPlanReviewBudget();
      },
      get reasoningEffort() {
        return self.getReasoningEffort();
      },
      get messages() {
        return self.conversation.view();
      },
      get bash() {
        return self.bash;
      },
      get mode() {
        return self.mode;
      },
      get maxToolRounds() {
        return self.maxToolRounds;
      },
      get hardMaxToolRounds() {
        return self.hardMaxToolRounds;
      },
      get maxTokens() {
        return self.maxTokens;
      },
      get schedules() {
        return self.schedules;
      },
      get sendTelegramFile() {
        return self.sendTelegramFile;
      },
      getSessionId: () => self.session?.id ?? null,
      getCompactedThisTurn: () => self._compactedThisTurn,
      setCompactedThisTurn: (v) => {
        self._compactedThisTurn = v;
      },
      setLastProviderOptionsShape: (shape) => {
        self._lastProviderOptionsShape = shape;
      },
      getCompactionStats: () => self.getCompactionStats(),
      getContextProtection: () => self.getContextProtection(),
      getBatchClientOptions: (signal) => self.getBatchClientOptions(signal),
      getCompactionSettings: (cw) => self.getCompactionSettings(cw),
      compactForContext: (provider, system, cw, signal, settings, overflow) =>
        self.compactForContext(provider, system, cw, signal, settings, overflow),
      extendHardCeilingForAutoCompaction: () => self.extendHardCeilingForAutoCompaction(),
      postTurnCompact: (provider, system, cw, signal) => self.postTurnCompact(provider, system, cw, signal),
      createTools: (bash, provider, mode, opts) => {
        const native = createTools(bash, provider, mode, {
          ...opts,
          executionRole: self.executionRole,
          hasWakePoll: self.hasWakePoll,
          credentialedProvider: self.providerId,
          planReviewBudget: self.requestPlanReviewBudget(),
          startPlanReview: (input, signal) => self.startPlanReview(input, signal),
          readPlanReview: (input) => self.readPlanReview(input),
          verifyWorkerEvidence: () => self.delegations.verifyWorkerEvidence(),
          deliverableReport: () => self.deliverableReport(),
        });
        return filterExecutionTools(native, native, self.executionRole);
      },
      runTask: (request, signal) => self.runTask(request, signal),
      runDelegation: (request, signal) => self.runDelegation(request, signal),
      readDelegation: (id, artifact) => self.readDelegation(id, artifact),
      sendDelegation: (id, message, replyTo, toolCallId, signal, writeScope) =>
        self.sendDelegation(id, message, replyTo, toolCallId, signal, writeScope),
      acceptDelegation: (input) => self.acceptDelegation(input),
      startCouncil: (input) => self.startCouncil(input),
      startPlanReview: (input, signal) => self.startPlanReview(input, signal),
      readPlanReview: (input) => self.readPlanReview(input),
      listDelegations: () => self.listDelegations(),
      killDelegation: (id) => self.killDelegation(id),
      executeBatchToolCall: (tools, toolCall, messages, signal) =>
        self.executeBatchToolCall(tools, toolCall, messages, signal),
      appendCompletedTurn: (user, asst) => {
        self.appendCompletedTurn(user, asst);
        self.acknowledgeProcessedResults(asst);
      },
      discardAbortedTurn: (user) => self.discardAbortedTurn(user),
      recordUsage: (usage, source, model, shape) => self.recordUsage(usage, source, model, shape),
      noteDeliberateCompaction: () => self.noteCacheCompaction(),
    };
  }

  /**
   * Persists mid-turn messages (steers) right away. When the user write-ahead
   * failed, the user row does not exist yet: appendCompletedTurn writes it with
   * the reply at turn end, so the DB order is steer, user, reply while memory
   * keeps user, steer, reply. Each seq still names its own row; only resume
   * order differs (pinned by conversation-seq-ownership.test.ts).
   */
  private appendMidTurnMessages(newMessages: ModelMessage[]): void {
    if (newMessages.length === 0) return;
    if (!this.sessionStore || !this.session) {
      this.conversation.appendMany(newMessages);
      return;
    }
    const insertedSeqs = appendMessages(this.session.id, newMessages);
    this.conversation.appendMany(newMessages, insertedSeqs);
    this.sessionStore.touchSession(this.session.id, this.bash.getCwd());
    this.session = this.sessionStore.getRequiredSession(this.session.id);
  }

  private appendCompletedTurn(userMessage: ModelMessage, newMessages: ModelMessage[]): void {
    if (newMessages.length === 0) return;

    const userIndex = this.conversation.lastIndexOf(userMessage);
    if (!this.sessionStore || !this.session) {
      this.conversation.appendMany(newMessages);
      return;
    }

    // Phase A5 — if the user message already has a persisted seq (set by
    // the write-ahead path), skip re-inserting it. The write-ahead row
    // will be upserted to status='completed' on the next `appendMessages`
    // call that sees it via ON CONFLICT, but here we only need to insert
    // the *new* assistant/tool messages so they get fresh sequence
    // numbers contiguous with the user row.
    const existingUserSeq = userIndex >= 0 ? this.conversation.seqAt(userIndex) : null;
    if (typeof existingUserSeq === "number") {
      // User row is already persisted (write-ahead). Insert only the new
      // assistant/tool messages so they get fresh sequence numbers
      // contiguous with the user row. Then flip the user row's status
      // from 'pending' to 'completed' so forensics + replay tooling can
      // tell the turn settled cleanly.
      const insertedSeqs = appendMessages(this.session.id, newMessages);
      markMessageCompleted(this.session.id, existingUserSeq);
      this.conversation.appendMany(newMessages, insertedSeqs);
      this.sessionStore.touchSession(this.session.id, this.bash.getCwd());
      this.session = this.sessionStore.getRequiredSession(this.session.id);
      return;
    }

    // No write-ahead row (it failed or was refused): the user row is written now,
    // AFTER any steer appendMidTurnMessages already persisted this turn.
    const insertedSeqs = appendMessages(this.session.id, [userMessage, ...newMessages]);
    if (userIndex >= 0) {
      this.conversation.setSeqAt(userIndex, insertedSeqs[0] ?? this.conversation.seqAt(userIndex));
    }
    this.conversation.appendMany(newMessages, insertedSeqs.slice(1));
    this.sessionStore.touchSession(this.session.id, this.bash.getCwd());
    this.session = this.sessionStore.getRequiredSession(this.session.id);
  }

  private fireHook(
    input: Parameters<typeof executeEventHooks>[0],
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof executeEventHooks>>> {
    return executeEventHooks(input, this.bash.getCwd(), signal);
  }

  /** `.catch` handler for a hook whose failure must not fail the caller — logged, never swallowed. */
  private hookFailed(event: string): (err: unknown) => void {
    return (err) => {
      logger.warn("orchestrator", `${event} hook failed`, {
        sessionId: this.session?.id,
        error: err instanceof Error ? err.message : String(err),
      });
    };
  }

  private estimateConversationChars(): number {
    let count = 0;
    for (const m of this.conversation.view()) {
      if (typeof m.content === "string") {
        count += m.content.length;
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p.type === "text" && p.text) {
            count += p.text.length;
          }
        }
      }
    }
    return count;
  }

  // ========================================================================
  // processMessage — main streaming turn loop (PIL enrichment, routing, LLM
  // stream, tool execution, compaction, hooks, observer notifications)
  // ========================================================================

  async *processMessage(
    userMessage: string,
    observer?: ProcessMessageObserver,
    images?: Array<{ path: string; mediaType: string; base64: string }>,
    turnOptions?: {
      /** Host-started and hidden from the transcript (background wake). */
      internalActivity?: boolean;
      /** Host-started `/ideal` autopilot turn: visible in the transcript, not the user's. */
      autopilotContinuation?: boolean;
      /** `/ideal start|resume` itself: the user's turn, which owns the autopilot it just armed. */
      idealAutopilotOwner?: boolean;
    },
  ): AsyncGenerator<StreamChunk, void, unknown> {
    yield* withTurnLogging(this, "processMessage", this.processMessageCore(userMessage, observer, images, turnOptions));
  }

  private async *processMessageCore(
    ...[userMessage, observer, images, turnOptions]: Parameters<Agent["processMessage"]>
  ): AsyncGenerator<StreamChunk, void, unknown> {
    // The user always wins: a message they typed stops the /ideal autopilot. Host
    // turns (background wake, autopilot continuation) are not the user, and
    // `/ideal start|resume` own the autopilot they just armed.
    if (!turnOptions?.internalActivity && !turnOptions?.autopilotContinuation && !turnOptions?.idealAutopilotOwner)
      this.yieldIdealAutopilot("user_message");
    // A background wake / autopilot continuation is not new user authorization to
    // buy more reviews. Keep the same owner/cwd allowance across these host turns.
    if (!turnOptions?.internalActivity && !turnOptions?.autopilotContinuation) this._planReviewAllowance = undefined;
    else if (this._planReviewAllowance) this._planReviewAllowance.budget.stopRequested = false;
    const threshold = Number(process.env.MUONROI_SILENT_ROTATION_THRESHOLD) || 80000;
    const currentChars = this.estimateConversationChars();
    logger.debug("orchestrator", "Checking silent session rotation threshold", { currentChars, threshold });

    // 1. Run classifier to decide execution route
    breadcrumb("pre-stream.subSessionClassify.start", { sessionId: this.session?.id });
    let routeAction: import("../pil/llm-classify.js").SubSessionAction = "DIRECT_ANSWER";
    const isMockMode =
      process.argv.includes("--mock-llm") ||
      !!(globalThis as any).__muonroiMockModel ||
      process.env.NODE_ENV === "test";
    const forceClassify = process.env.MUONROI_FORCE_ROUTING_CLASSIFY === "1";

    // Routing can wait on provider pacing before MessageProcessor owns a turn.
    // Expose that wait to abort() without replacing a nested caller's controller.
    const ownsRoutingController = !this.abortController;
    // Only a top-level turn (no owner above it) may release the controller after a
    // watchdog kill; a nested turn shares its owner's controller and must not null it.
    const isTopLevelTurn = ownsRoutingController;
    if (isTopLevelTurn) this._steersInFlight = [];
    const routingController = this.abortController ?? new AbortController();
    if (ownsRoutingController) this.abortController = routingController;
    try {
      if (this.executionRole === "orchestrator" || (isMockMode && !forceClassify)) {
        // Name the actual reason: the orchestrator role (every TUI/headless main
        // session) never router-forks or silently rotates, regardless of
        // MUONROI_FORCE_ROUTING_CLASSIFY — a "mock/test mode" message here sent
        // a harness diagnosis down the wrong path.
        logger.debug("orchestrator", "Skipping sub-session routing classification", {
          reason: this.executionRole === "orchestrator" ? "orchestrator-role" : "mock-mode",
          executionRole: this.executionRole,
        });
      } else {
        try {
          const { classifySubSessionAction } = await import("../pil/llm-classify.js");
          // Feed the recent-conversation digest so the router can actually honour
          // its "decide based on the conversation history" contract — otherwise a
          // continuation ("ok làm phần đó đi") is judged in isolation and can be
          // mis-routed as a fresh/unrelated task. Passing contextInfo also turns
          // on the session-size metadata block the ROTATE_SESSION rule relies on.
          const routeResult = await classifySubSessionAction(
            this.modelId,
            userMessage,
            {
              currentChars,
              threshold,
              recentTurns: this._buildRecentTurnsSummary(),
            },
            routingController.signal,
          );
          if (routeResult) {
            routeAction = routeResult.action;
            logger.info("orchestrator", "Routing action selected for user message", {
              action: routeAction,
              confidence: routeResult.confidence,
              reason: routeResult.reason,
            });
          }
        } catch (err) {
          if (routingController.signal.aborted) {
            logger.debug("orchestrator", "Routing classification cancelled", {
              error: err instanceof Error ? err.message : String(err),
            });
          } else {
            logger.error("orchestrator", "Routing classification failed, falling back to DIRECT_ANSWER", {
              error: err,
            });
          }
        }
      }
      routingController.signal.throwIfAborted();
    } finally {
      if (ownsRoutingController && this.abortController === routingController) this.abortController = null;
    }
    breadcrumb("pre-stream.subSessionClassify.end", { sessionId: this.session?.id, routeAction });

    // Reactive escalation — override a DIRECT_ANSWER route (the router's blind
    // spot on read-heavy analysis, and its silent-degrade to DIRECT on classify
    // failure) when the PREVIOUS turn's observed tool load proves the session is
    // doing heavy multi-tool work. Deterministic, based on real execution, not a
    // prompt guess. Only rescues DIRECT_ANSWER — never hijacks a deliberate
    // ROTATE_SESSION. See reactive-delegation.ts.
    if (
      this.executionRole !== "orchestrator" &&
      routeAction === "DIRECT_ANSWER" &&
      shouldReactivelyEscalate(this._lastTurnToolChars)
    ) {
      logger.info("orchestrator", "Reactive escalation to sub-session (prior turn tool-heavy)", {
        prevTurnToolChars: this._lastTurnToolChars,
      });
      routeAction = "SPAWN_SUB_SESSION";
    }

    // Feature B1 — enter /ideal via natural language. When the router judged the
    // user EXPLICITLY asked to enter ideal/product-loop/build mode to build what
    // was discussed, dispatch the product loop for this turn and stream its chunks
    // into the current output. The conversation context flows automatically via
    // Feature A (runProductLoopV1 captures a recent-turns summary). Fail-open: on
    // any dispatch error, fall through to the ordinary turn so the user is never
    // stranded. Skipped when the flag is off (routes as a normal task instead).
    if (routeAction === "ENTER_IDEAL") {
      if (isIdealNlEntryEnabled()) {
        logger.info("orchestrator", "ENTER_IDEAL route — dispatching product loop for this turn", {});
        try {
          yield {
            type: "toast",
            toastLevel: "info",
            content: "Đang vào chế độ /ideal để xây dựng những gì đã thảo luận...",
          };
          yield* this.runProductLoopV1(
            {
              subcommand: "start",
              idea: userMessage,
              flags: { ...IDEAL_LOOP_DEFAULTS },
            },
            { observer },
          );
          return;
        } catch (err) {
          logger.error("orchestrator", "ENTER_IDEAL dispatch failed — falling back to normal turn", { error: err });
          // Fall through to the ordinary turn below (routeAction stays ENTER_IDEAL
          // but no branch consumes it beyond here, so it behaves like DIRECT_ANSWER).
        }
      } else {
        // Flag off — treat as an ordinary multi-step task so the intent isn't lost.
        routeAction = "SPAWN_SUB_SESSION";
      }
    }

    const shouldRotate =
      this.executionRole !== "orchestrator" && (currentChars > threshold || routeAction === "ROTATE_SESSION");

    if (shouldRotate && this.session && this.sessionStore) {
      logger.info("orchestrator", "Triggering silent session rotation", {
        parentSessionId: this.session.id,
        currentChars,
      });
      yield { type: "content", content: "\n⋯ Xoay vòng session ngầm để tối ưu hóa context (Anti-Mù active)...\n" };
      const parentSessionId = this.session.id;
      try {
        const path = await import("node:path");
        const flowDir = path.join(runAnchoredStateRoot(this.bash.getCwd()), ".muonroi-flow");
        const { deliberateCompact } = await import("../flow/compaction/index.js");
        const { getDatabase } = await import("../storage/db.js");
        const { appendCompaction, getNextMessageSequence } = await import("../storage/transcript.js");

        const cr = await deliberateCompact(flowDir, this.conversation.view(), "", 4096, this.modelId);
        if (!cr.summary.trim()) {
          throw new Error("Compaction returned an empty summary; retaining the main session and history");
        }

        const newSession = this.sessionStore.createSession(this.modelId, this.mode, this.bash.getCwd());
        const db = getDatabase();
        this.sessionStore.linkChild(newSession.id, parentSessionId, "rotation");

        const summaryMessage = createCompactionSummaryMessage(cr.summary);
        const nextSeq = getNextMessageSequence(newSession.id);
        appendCompaction(newSession.id, nextSeq, cr.summary, cr.tokensBeforeCompress);

        this.session = this.sessionStore.getRequiredSession(newSession.id);
        updateLogContext({ sessionId: newSession.id, parentSessionId });
        this.conversation.restore([summaryMessage], [null]);

        this.sessionStore.touchSession(newSession.id, this.bash.getCwd());
        logger.info("orchestrator", "Silent session rotation completed successfully", {
          parentSessionId,
          newSessionId: newSession.id,
          summaryLength: cr.summary.length,
          tokensBeforeCompress: cr.tokensBeforeCompress,
        });
      } catch (err) {
        logger.error("orchestrator", "silent session rotation failed", { error: err });
      }
    }

    let isSubSessionForked = false;
    let parentSessionId: string | null = null;
    let subSessionId: string | null = null;
    // Main's ledger lives only in memory; the absorb below reloads main from
    // storage and would silently drop it (see restoreDelegationLedgerIfPending).
    let parentCarriedDelegationLedger = false;
    // Round 9 (G13): `this.bash` is ONE shared BashTool instance for the
    // whole Agent lifetime — forking a sub-session swaps `this.session` /
    // the conversation but NEVER creates a new BashTool, so a `cd` the child
    // runs (into a challenge/repo subdirectory, say) mutates the SAME cwd
    // the parent will resume into. Measured live: debug.log's
    // "[flow/run-root] flow-state dir re-anchored to the run root (tool cwd
    // had drifted)" firing repeatedly, and the TUI status bar's path ending
    // inside a challenge subdirectory after a sub-session turn. Captured
    // here (before the fork) and restored in this function's own `finally`
    // below, so the child's cwd changes never leak back to the parent —
    // "isolate per session" without the cost of a second BashTool.
    const parentCwdAtFork = this.bash.getCwd();
    const previousHelperOwner = this._helperParentSessionId;
    const previousLogParent = getLogContext().parentSessionId;
    const previousHelperCwd = this._helperParentCwd;
    const parentDelegationCwdAtFork = previousHelperCwd ?? this.session?.cwdAtStart ?? parentCwdAtFork;

    // Round 12 (G15): `routerSubSessions: false` keeps the CURRENT turn on
    // the main session/main model — router SPAWN_SUB_SESSION and reactive
    // escalation (both converge on `routeAction === "SPAWN_SUB_SESSION"`,
    // the ONLY thing this block's condition reads) hand the turn to a
    // WORKER-tier child by construction, which is exactly what a project
    // whose OWN framework requires the orchestrator tier to hold the whole
    // turn (stage mapping, a written brief, judgement) cannot afford. Gating
    // this single entry condition — rather than each upstream setter of
    // `routeAction` — covers every path uniformly: nothing downstream of
    // this block reads `routeAction` again, so skipping it here falls
    // straight through to the ordinary (non-forked) turn body below,
    // unchanged. Logged ONCE per turn, only when the router/escalation
    // actually wanted to fork and was overridden — not on every turn.
    if (routeAction === "SPAWN_SUB_SESSION" && this.session && this.sessionStore && !isRouterSubSessionsEnabled()) {
      logger.info("orchestrator", "routerSubSessions disabled — keeping this turn on the main session", {
        sessionId: this.session.id,
      });
    }

    if (routeAction === "SPAWN_SUB_SESSION" && this.session && this.sessionStore && isRouterSubSessionsEnabled()) {
      yield { type: "toast", toastLevel: "info", content: "Đang khởi tạo sub-session ngầm để xử lý tác vụ..." };
      parentSessionId = this.session.id;
      breadcrumb("pre-stream.subSessionSpawn.start", { sessionId: parentSessionId });
      // Defect B fix: snapshot the pre-fork state BEFORE any of the writes
      // below, so a throw mid-fork (this.session/this.modelId — and, in the
      // resume branch, this.conversation too — already switched
      // to the CHILD's values, but before `isSubSessionForked` is set true)
      // can be rolled back exactly in the catch, instead of relying on that
      // flag: the flag is set AFTER the two throw-capable calls
      // (loadSessionChainTranscriptState, touchSession), so a throw from
      // either of them left it false and the finally block's restore (which
      // is itself correctly gated on that flag — it also absorbs the
      // child's output, which must NOT run when the fork never completed)
      // never fires, silently leaking the child's model/session/messages
      // onto every subsequent turn of this Agent instance.
      parentCarriedDelegationLedger =
        this._delegationLedgerRestorePending || this.conversation.view().some((m) => isDelegationLedgerMessage(m));
      const sessionBeforeFork = this.session;
      const modelIdBeforeFork = this.modelId;
      const conversationBeforeFork = this.conversation.snapshot();
      try {
        const { loadLatestCompaction, getNextMessageSequence, appendCompaction } = await import(
          "../storage/transcript.js"
        );
        const { getDatabase } = await import("../storage/db.js");
        const db = getDatabase();

        // Check if there is already an active child session for this parent session
        const activeSubSession = db
          .prepare(
            "SELECT id, title, updated_at FROM sessions WHERE parent_session_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
          )
          .get(parentSessionId) as { id: string; title: string | null; updated_at: string } | undefined;

        let shouldResume = false;
        if (activeSubSession) {
          const updatedAt = new Date(activeSubSession.updated_at).getTime();
          const now = Date.now();
          const diffMins = (now - updatedAt) / (60 * 1000);
          // Round 4 (G9): recency alone used to be sufficient to resume — an
          // unrelated request within the 15-minute window resumed the OLD
          // sub-session's context regardless of what it was actually about
          // (measured live: session 69e68c766fcf's "hunt/stage0" request
          // resumed the SEAL challenge sub-session's 29-message context).
          // `shouldResumeSubSession` adds a relatedness check on top of the
          // existing staleness check — see its own doc comment for the
          // fail-CLOSED (fork fresh) default on every uncertain path.
          const decision = await shouldResumeSubSession({
            diffMins,
            activeGoal: activeSubSession.title,
            newRequest: userMessage,
            classify: async (newRequest, activeGoal) => {
              if (isMockMode && !forceClassify) return null; // unreachable in plain mock mode — routeAction never becomes SPAWN_SUB_SESSION without classification
              try {
                const { classifySubSessionRelatedness } = await import("../pil/llm-classify.js");
                return await classifySubSessionRelatedness(this.modelId, newRequest, activeGoal);
              } catch (err) {
                logger.error("orchestrator", "Sub-session relatedness classification failed", { error: err });
                return null;
              }
            },
          });

          if (decision.resume) {
            shouldResume = true;
            subSessionId = activeSubSession.id;
          } else {
            // Stale OR unrelated: mark as abandoned either way — the decision
            // object's own `reason` already distinguishes them in the log.
            db.prepare("UPDATE sessions SET status = 'abandoned', updated_at = ? WHERE id = ?").run(
              new Date().toISOString(),
              activeSubSession.id,
            );
            logger.info("orchestrator", "Active sub-session not resumed — marked as abandoned", {
              parentSessionId,
              subSessionId: activeSubSession.id,
              diffMins,
              reason: decision.reason,
            });
          }
        }

        if (shouldResume && subSessionId) {
          yield {
            type: "toast",
            toastLevel: "info",
            content: "Phát hiện sub-session trước đó bị gián đoạn, đang khôi phục...",
          };
          this.session = this.sessionStore.getRequiredSession(subSessionId);
          // Round 9 (HR8, latent gap exposed by subAgentModel): a resumed
          // session's OWN turn must run with ITS OWN stored model, not
          // whatever `this.modelId` currently holds from the parent —
          // previously harmless (round 2/3 always made the child inherit the
          // SAME value as the parent), but subAgentModel can genuinely
          // differ.
          this.modelId = this.session.model;
          updateLogContext({ sessionId: subSessionId, parentSessionId, model: this.modelId });
          const childState = loadSessionChainTranscriptState(subSessionId);
          this.conversation.restore(refreshSubSessionToolContract(childState.messages), childState.seqs);
          this.sessionStore.touchSession(subSessionId, this.bash.getCwd());
          isSubSessionForked = true;
          this._helperParentSessionId = previousHelperOwner ?? parentSessionId;
          this._helperParentCwd = parentDelegationCwdAtFork;
          logger.info("orchestrator", "Resumed child sub-session successfully", {
            parentSessionId,
            subSessionId,
          });
        } else {
          const latest = loadLatestCompaction(parentSessionId);
          // Round 9 (HR8): a SPAWN_SUB_SESSION child gets the project's
          // `subAgentModel` override when set (owner correction to round 2's
          // G3 mistake of making every sub-session inherit the main
          // session's `model` pin unconditionally) — unset means unchanged
          // behaviour (the child inherits `this.modelId` exactly as before).
          // Computed once and reused below for `this.modelId` too: the
          // `sessions` row alone is not what the child's OWN turn actually
          // dispatches with — `this.modelId` is a separate Agent-instance
          // field that round 2/3 never had to touch (the child always
          // inherited the SAME value), but subAgentModel can genuinely
          // differ from the main session's model, so it must be updated
          // here or the child's turn silently keeps running on the parent's
          // model despite its own `sessions.model` row saying otherwise.
          const subAgentModelOverride = getProjectSubAgentModel();
          const newSession = this.sessionStore.createSession(
            subAgentModelOverride ?? this.modelId,
            this.mode,
            this.bash.getCwd(),
          );
          this.sessionStore.linkChild(newSession.id, parentSessionId, "subagent");
          subSessionId = newSession.id;
          // Round 4 (G9): record the ORIGINAL goal this sub-session was forked
          // for, so a LATER request deciding whether to resume it (see
          // `shouldResumeSubSession` above) has something real to compare
          // against instead of resuming purely by recency.
          this.sessionStore.setTitle(newSession.id, userMessage);

          // Seed the child with the parent's CURRENT working set — after a
          // compaction that is already [summary, ...kept raw tail] (see the
          // compactForContext assignment). Previously the compaction branch
          // reseeded ONLY [summary], discarding the kept raw tail — so a forked
          // council/debate saw a bare generic summary instead of the actual
          // recent discussion the user pointed at ("debate THESE parts"), and
          // drifted off-topic. Keep the tail; just guarantee the summary is
          // present and persist the compaction row for the child's continuity.
          const seedMessages: ModelMessage[] = refreshSubSessionToolContract(this.conversation.view());
          const seedSeqs: Array<number | null> = [...this.conversation.seqs()];
          if (latest?.summary) {
            if (!isCompactionSummaryMessage(seedMessages[0])) {
              seedMessages.unshift(createCompactionSummaryMessage(latest.summary));
              seedSeqs.unshift(null);
            }
            const nextSeq = getNextMessageSequence(subSessionId);
            appendCompaction(subSessionId, nextSeq, latest.summary, latest.tokensBefore);
          }

          // Add sub-session overlay system message
          const overlayMessage: ModelMessage = {
            role: "system",
            content:
              `You are executing a sub-task delegated by the Main Session in an isolated, temporary Sub-Session.\n` +
              `Your assignment is to gather evidence and perform the scoped work needed for: "${userMessage}"\n` +
              `The Main Session owns the goal, acceptance decision and final user-facing answer. Return a concise deliverable to main, not a final answer on its behalf.\n\n` +
              `Your Operating Boundaries & Rules:\n` +
              `${SUB_SESSION_TOOL_BOUNDARY}\n` +
              `2. Stay strictly focused on completing the request. Do not engage in social chat or pleasantries.\n` +
              `${SUB_SESSION_COMPLETION_RULE}\n` +
              `4. Your final response MUST contain a structured summary: Key Changes (file paths), Verification Details (commands and observed results), Remaining Blockers, and Result Summary. Cite tool/artifact IDs where available so main can retrieve full evidence.\n` +
              `5. All intermediate tool calls, raw tool outputs, and diagnostic traces will remain isolated inside this sub-session and will not bloat the parent session.`,
          };
          seedMessages.push(overlayMessage);
          seedSeqs.push(null);

          this.session = this.sessionStore.getRequiredSession(subSessionId);
          this.conversation.restore(seedMessages, seedSeqs);
          this.sessionStore.touchSession(subSessionId, this.bash.getCwd());
          // Round 9 (HR8): keep `this.modelId` in sync with the child's own
          // `sessions.model` row — this is the field MessageProcessorDeps
          // actually reads (see `_buildMessageProcessorDeps`), not the row.
          if (subAgentModelOverride) this.modelId = subAgentModelOverride;
          updateLogContext({ sessionId: subSessionId, parentSessionId, model: this.modelId });

          isSubSessionForked = true;
          this._helperParentSessionId = previousHelperOwner ?? parentSessionId;
          this._helperParentCwd = parentDelegationCwdAtFork;
          logger.info("orchestrator", "Forked child sub-session successfully", {
            parentSessionId,
            subSessionId,
          });
        }
      } catch (err) {
        logger.error("orchestrator", "Forking child sub-session failed, falling back to main session", { error: err });
        // Defect B fix: restore from the pre-fork snapshot UNCONDITIONALLY —
        // do not gate this on `isSubSessionForked`, which the throwing call
        // itself prevented from ever being set. Cheap direct reference
        // restores (no DB round-trip needed): safe even when nothing was
        // actually mutated yet (the values are simply reassigned to
        // themselves in that case).
        this.session = sessionBeforeFork;
        this.modelId = modelIdBeforeFork;
        updateLogContext({ sessionId: this.session.id, parentSessionId: previousLogParent, model: this.modelId });
        this.conversation.restoreSnapshot(conversationBeforeFork);
      }
      breadcrumb("pre-stream.subSessionSpawn.end", { sessionId: subSessionId ?? parentSessionId });
    }

    let processor = new MessageProcessor(this._buildMessageProcessorDeps());
    // Persisted boundary for THIS helper turn. Sequence numbers survive the
    // compaction that can replace/shrink the conversation before handoff. They also
    // exclude earlier answers when a resumed child produces no new deliverable.
    const preTurnFirstSeq = isSubSessionForked && subSessionId ? getNextMessageSequence(subSessionId) : undefined;
    const autoCommitOn = this.executionRole !== "orchestrator" && isAutoCommitEnabled();
    const cwd = this.bash.getCwd();
    const dirtyBefore = autoCommitOn ? await snapshotDirtyPaths(cwd) : new Set<string>();

    // Top-level turn watchdog. The per-chunk stall watchdog only covers
    // streamText byte flow; it does NOT cover a turn generator that keeps the
    // socket open but never RETURNS after the model is done. Observed live:
    // xai/grok-composer-2.5-fast fires onFinish/llm-done (finishReason=stop) but
    // its stream generator never terminates, so processor.run() hangs, the UI's
    // `for await` never ends, finalizeActiveTurn never runs, and the TUI stays
    // frozen in the "processing" state (partial/raw markdown) until the next
    // message forces a new run. Mirrors the council-continuation guard (idle +
    // hard total). On fire we abort the turn and emit a terminal `done` so the
    // consumer finalizes cleanly instead of hanging forever. idleMs resets on
    // every yielded chunk, so long legitimate tool calls are safe; totalMs is a
    // hard ceiling (0 = disabled by default, since a big multi-tool turn is not a
    // hang). Env-overridable.
    const { withTurnWatchdog, TurnStallError } = await import("./turn-watchdog.js");
    const turnIdleMs = Number(process.env.MUONROI_TURN_IDLE_MS ?? 120_000);
    const turnTotalMs = Number(process.env.MUONROI_TURN_TOTAL_MS ?? 0);
    // One controller owns helper execution AND main's acceptance step. Nested
    // processors must not clear it between those two parts of the same turn.
    const ownsHelperController = isSubSessionForked && !this.abortController;
    if (ownsHelperController) this.abortController = new AbortController();
    const helperController = isSubSessionForked ? this.abortController : null;
    const forwardHelperAbort = () => helperController?.abort(this.externalAbortContext?.reason());
    if (ownsHelperController && this.externalAbortContext) {
      if (this.externalAbortContext.signal.aborted) forwardHelperAbort();
      else this.externalAbortContext.signal.addEventListener("abort", forwardHelperAbort, { once: true });
    }
    let helperTurnSettled = false;
    let helperFailure: string | undefined;
    let helperReceipt: string | null = null;

    try {
      let attempts = 0;
      const maxAttempts = 3;
      const conversationSnapshot = this.conversation.snapshot();

      while (attempts < maxAttempts) {
        try {
          attempts++;
          try {
            const stream = withTurnWatchdog(processor.run(userMessage, observer, images, turnOptions), {
              idleMs: turnIdleMs,
              totalMs: turnTotalMs,
              label: "assistant turn",
              // Hold the turn open while a human is answering a blocking card
              // OR while a tool call is still inside its own deadline. The idle
              // timer only resets on yielded chunks, so a single long tool call
              // is indistinguishable from a wedge without this — see
              // tool-activity.ts (session 708f0fc4ac8b).
              shouldSuppressFire: () => isInteractivePaused() || isToolActivityLive(),
              // Re-arm (once per fresh signal) when a request was issued to the
              // provider inside the window that just elapsed, so pre-stream setup,
              // retry backoff and the model's time-to-first-byte stop sharing a
              // single 120s budget. See turn-progress.ts.
              hasProgressSince: (sinceMs) => hasTurnProgressSince(sinceMs),
            });
            for await (const chunk of stream) {
              if (isSubSessionForked) {
                if (chunk.type === "error") {
                  helperFailure = chunk.content ?? "Helper reported an error";
                  yield { type: "toast", toastLevel: "warn", content: helperFailure };
                  continue;
                }
                // Helper prose is evidence for main, not the user's final answer.
                if (["content", "reasoning", "structured_response", "done"].includes(chunk.type)) continue;
              }
              yield chunk;
            }
          } catch (stallErr) {
            // A hung turn is NOT a transient error — retrying it (below) would
            // just hang again. Abort, surface a toast, and terminate the turn.
            if (stallErr instanceof TurnStallError) {
              logger.warn("orchestrator", "Top-level turn watchdog fired — finalizing turn", {
                kind: stallErr.kind,
                message: stallErr.message,
              });
              const killedController = this.abortController;
              killedController?.abort(new DOMException(stallErr.message, "TimeoutError"));
              // The killed turn's own `finally` is what normally clears the controller, but
              // it only runs once the hung provider call settles — and a call that ignores
              // the abort never does. Left in place, the aborted controller made every
              // later `processMessage` throw in its routing preamble (session
              // 7f24048ad75d: 21 typed messages, no turn). A top-level turn releases it
              // here; the killed run's finally compares identity, so it stays harmless.
              if (isTopLevelTurn && killedController && this.abortController === killedController) {
                this.abortController = null;
              }
              // Messages typed during the killed request were drained into it and never
              // answered. Hand them back to the host to re-queue; with no host hook say so.
              const unanswered = this._steersInFlight;
              this._steersInFlight = [];
              let unansweredNotice = "";
              if (unanswered.length > 0) {
                let handedBack = false;
                try {
                  if (this.steerRestore) {
                    this.steerRestore(unanswered);
                    handedBack = true;
                  }
                } catch (restoreErr) {
                  logger.error("orchestrator", "steer hand-back after watchdog kill failed", {
                    error: (restoreErr as Error)?.message,
                    count: unanswered.length,
                  });
                }
                if (!handedBack) {
                  unansweredNotice = ` Not answered: ${unanswered.map((t) => JSON.stringify(t.slice(0, 120))).join(", ")}.`;
                }
              }
              // A watchdog kill must leave the SAME three artifacts a thrown
              // provider error leaves (tool-engine.ts error path) — otherwise it
              // ends the turn more quietly than a crash and the whole failure is
              // invisible: session 1096fc59144c lost two glm-4.7 turns with zero
              // `error` rows, zero transcript entries and both user rows stuck at
              // `status='pending'`, so the screen was simply blank and the DB
              // could not distinguish it from a turn that never ran.
              //   1. a durable `error` interaction_log row (forensics),
              //   2. the write-ahead user row flipped off `pending`,
              //   3. an `error` chunk, not a toast — the UI folds `error` content
              //      into the transcript, while a toast auto-dismisses.
              const stallMessage = `Turn ended by watchdog: ${stallErr.message}${unansweredNotice}`;
              // Attribute the hang to the phase that STARTED without a closing
              // breadcrumb — see the `preStreamPhase` helper in
              // message-processor.ts and the coarse "pre-stream.toolEngine"
              // pair in tool-engine.ts. Scoped to THIS turn's session id:
              // `getLastOpenPhase` tracks open phases per session, so a
              // concurrent nested run (a forked sub-session, an `/ideal`
              // sprint) can no longer shadow the run that actually hung. A
              // session with nothing open yields null — the honest answer, and
              // still far better than the prior "no evidence at all" state
              // (session 1e9db4d68da0: a watchdog kill with zero
              // interaction_logs / call_accounting rows anywhere in the
              // 120s window).
              let lastOpenPhase: string | null = null;
              try {
                lastOpenPhase = getLastOpenPhase(this.session?.id);
              } catch (breadcrumbErr) {
                logger.error("orchestrator", "watchdog lastPhase lookup failed", {
                  error: (breadcrumbErr as Error)?.message,
                });
              }
              if (this.session) {
                try {
                  logInteraction(this.session.id, "error", {
                    eventSubtype: "watchdog",
                    data: { message: stallMessage.slice(0, 200), kind: stallErr.kind, lastPhase: lastOpenPhase },
                  });
                } catch (logErr) {
                  logger.error("orchestrator", "watchdog error-log failed", { error: logErr });
                }
                try {
                  // No-op when the inner path already salvaged + finalized the
                  // row (the UPDATE is scoped to status='pending').
                  markLatestPendingMessageErrored(this.session.id);
                } catch (markErr) {
                  logger.error("orchestrator", "watchdog pending-message mark failed", { error: markErr });
                }
              }
              yield { type: "error", content: stallMessage, isAuthError: false, isWatchdogStall: true };
              yield { type: "done" };
            } else {
              throw stallErr;
            }
          }
          break;
        } catch (err) {
          if (isSubSessionForked && isTransientError(err) && attempts < maxAttempts && subSessionId) {
            logger.warn("orchestrator", "Transient error in sub-session, retrying", {
              attempt: attempts,
              error: err,
            });
            yield {
              type: "content",
              content: `\n⚠️ Có lỗi mạng hoặc rate limit xảy ra trong sub-session (lần thử ${attempts}/${maxAttempts}). Đang thử lại...\n`,
            };
            this.conversation.restoreSnapshot(conversationSnapshot);
            processor = new MessageProcessor(this._buildMessageProcessorDeps());
          } else if (isSubSessionForked && !helperController?.signal.aborted) {
            helperFailure = err instanceof Error ? err.message : String(err);
            logger.error("orchestrator", "Helper failed; returning control to main", {
              subSessionId,
              error: helperFailure,
            });
            yield { type: "toast", toastLevel: "warn", content: helperFailure };
            break;
          } else {
            throw err;
          }
        }
      }
      helperTurnSettled = true;

      if (autoCommitOn) {
        const auto = await maybeAutoCommitTurn({ cwd, dirtyBefore, userMessage }).catch((err) => {
          logger.error("orchestrator", "auto-commit unexpected failure", { error: err });
          return { committed: false } as AutoCommitResult;
        });
        if (auto.committed) {
          yield {
            type: "content",
            content: `\n✓ Auto-committed ${auto.fileCount} file(s) → ${auto.sha} (${AUTO_COMMIT_ATTRIBUTION})\n`,
          };
        } else if (auto.reason === "outside-run-root") {
          // A silently-skipped commit is exactly the "reported success for
          // something that did not happen" shape this repo exists to remove —
          // so a containment refusal is always visible, never just logged.
          yield {
            type: "content",
            content: `\n⚠ Auto-commit REFUSED — ${auto.detail ?? "commit target is outside this run's directory."}\n`,
          };
        }
      }
    } finally {
      try {
        if (isSubSessionForked && parentSessionId && this.sessionStore) {
          try {
            const { loadTranscriptState } = await import("../storage/transcript.js");

            // Restore parent session
            this.session = this.sessionStore.getRequiredSession(parentSessionId);
            // Round 9 (HR8): `this.modelId` may have been switched to
            // `subAgentModel` for the child's own turn (see the fork branch
            // above) — restore it to the PARENT's own model so the main
            // session's NEXT turn keeps running on `model`, never leaking the
            // sub-agent override past the sub-session's lifetime.
            this.modelId = this.session.model;
            updateLogContext({ sessionId: parentSessionId, parentSessionId: previousLogParent, model: this.modelId });
            // Round 9 (G13): restore the cwd the PARENT actually had before
            // the fork — undoes whatever `cd` the child ran, so the child's
            // tool-cwd changes never leak into the parent's next turn (see
            // `parentCwdAtFork`'s doc comment above). Best-effort: a path that
            // no longer exists (rare — the child deleted its own cwd) must not
            // block absorbing the child's output, so this never throws past
            // the finally's own try/catch either way.
            try {
              this.bash.setCwd(parentCwdAtFork);
            } catch (cwdErr) {
              logger.warn("orchestrator", "Failed to restore parent cwd after sub-session absorb", {
                parentCwdAtFork,
                error: cwdErr instanceof Error ? cwdErr.message : String(cwdErr),
              });
            }

            const parentState = loadTranscriptState(parentSessionId);
            this.conversation.restore(parentState.messages, parentState.seqs);
            // Re-arm only when main carried one: a ledger appearing where none
            // was would shift main's whole cached message prefix.
            if (parentCarriedDelegationLedger) this._delegationLedgerRestorePending = true;

            this._helperParentSessionId = previousHelperOwner;
            this._helperParentCwd = previousHelperCwd;
            // Restore ownership before attempting a child transcript read:
            // a failed read must not strand the UI on the helper context.
            const childState = loadTranscriptState(subSessionId!);
            const finalMessages = salvageSubSessionOutput(childState.messages, {
              firstSeq: preTurnFirstSeq!,
              messageSeqs: childState.seqs,
            });
            if (helperTurnSettled && !helperController?.signal.aborted) {
              helperReceipt = buildHelperReceipt(subSessionId!, finalMessages, helperFailure);
              const receiptMessage: ModelMessage = { role: "system", content: helperReceipt };
              const receiptSeqs = appendMessages(parentSessionId, [receiptMessage]);
              this.conversation.appendMany([receiptMessage], receiptSeqs);
              // Child reads become owner delivery only once their evidence has
              // actually been persisted into main's receipt. An interrupted
              // helper must not consume the owner's only completion notice.
              for (const message of finalMessages) {
                if (message.role !== "tool" || !Array.isArray(message.content)) continue;
                for (const result of message.content) {
                  if (
                    result.type !== "tool-result" ||
                    result.toolName !== "delegation_read" ||
                    result.output.type !== "text"
                  )
                    continue;
                  const jobId = result.output.value.match(/^jobId=([^\r\n]+)/)?.[1];
                  if (jobId) await this.delegations.read(jobId, true, "notice");
                }
              }
              logger.info("orchestrator", "Returned helper evidence to main for acceptance", {
                parentSessionId,
                subSessionId,
                absorbedMessagesCount: finalMessages.length,
              });
            }
          } catch (err) {
            logger.error("orchestrator", "Failed to absorb sub-session final summary", { error: err });
          }
        }
        if (
          helperReceipt &&
          helperTurnSettled &&
          !helperController?.signal.aborted &&
          this.session?.id === parentSessionId
        ) {
          yield { type: "toast", toastLevel: "info", content: "Main đang đánh giá kết quả từ helper..." };
          const mainProcessor = new MessageProcessor(this._buildMessageProcessorDeps());
          try {
            yield* withTurnWatchdog(
              mainProcessor.run(userMessage, observer, images, { retainModel: true, ...turnOptions }),
              {
                idleMs: turnIdleMs,
                totalMs: turnTotalMs,
                label: "main acceptance turn",
                shouldSuppressFire: () => isInteractivePaused() || isToolActivityLive(),
                hasProgressSince: (sinceMs) => hasTurnProgressSince(sinceMs),
              },
            );
          } catch (err) {
            logger.error("orchestrator", "Main helper acceptance failed", { parentSessionId, error: String(err) });
            if (err instanceof TurnStallError) {
              helperController?.abort(new DOMException(err.message, "TimeoutError"));
              if (this.session) {
                logInteraction(this.session.id, "error", {
                  eventSubtype: "watchdog",
                  data: { message: err.message, phase: "main-acceptance" },
                });
                markLatestPendingMessageErrored(this.session.id);
              }
              yield {
                type: "error",
                content: `Turn ended by watchdog: ${err.message}`,
                isAuthError: false,
                isWatchdogStall: true,
              };
              yield { type: "done" };
            } else {
              // biome-ignore lint/correctness/noUnsafeFinally: Main acceptance is a new turn; propagate its failure after the nested ownership cleanup.
              throw err;
            }
          }
        }
      } finally {
        this._helperParentSessionId = previousHelperOwner;
        this._helperParentCwd = previousHelperCwd;
        if (ownsHelperController) {
          this.externalAbortContext?.signal.removeEventListener("abort", forwardHelperAbort);
          if (this.abortController === helperController) this.abortController = null;
        }
      }
    }

    // Feature B2 — post-turn dispatch of a pending `enter_ideal` request. The
    // enter_ideal tool ran during this turn's tool phase and recorded the idea;
    // now that the tool phase (and any sub-session absorb) is done, dispatch the
    // product loop and stream its chunks into the same turn output. Cleared first
    // so a dispatch failure or re-entrancy cannot loop. The conversation context
    // flows automatically via Feature A inside runProductLoopV1.
    const pendingEnterIdeal = this._pendingEnterIdeal;
    this._pendingEnterIdeal = null;
    if (pendingEnterIdeal && isIdealToolEntryEnabled()) {
      logger.info("orchestrator", "enter_ideal tool — dispatching product loop after turn", {});
      try {
        yield {
          type: "toast",
          toastLevel: "info",
          content: "Đang vào chế độ /ideal để xây dựng những gì đã thảo luận...",
        };
        yield* this.runProductLoopV1(
          {
            subcommand: "start",
            idea: pendingEnterIdeal.idea,
            flags: { ...IDEAL_LOOP_DEFAULTS },
          },
          { observer },
        );
      } catch (err) {
        logger.error("orchestrator", "enter_ideal dispatch failed", { error: err });
        yield { type: "toast", toastLevel: "warn", content: "Không thể vào /ideal — vui lòng chạy /ideal thủ công." };
      }
    }
  }

  /**
   * Build the DI surface MessageProcessor (Phase 12.4) needs to reach back
   * into Agent state without holding a circular reference. Exposes array
   * the conversation state (every write goes through its methods; `messages`
   * is its read-only view, read at use time) and bound
   * callbacks for behavior. Built per call — allocation cost is negligible
   * against the streamText spend.
   */
  private _buildMessageProcessorDeps(): MessageProcessorDeps {
    const self = this;
    return {
      requestHistory: self._requestHistory,
      get messages() {
        return self.conversation.view();
      },
      get conversation() {
        return self.conversation;
      },
      get session() {
        return self.session;
      },
      get sessionStore() {
        return self.sessionStore;
      },
      get bash() {
        return self.bash;
      },
      get mode() {
        return self.mode;
      },
      get modelId() {
        return self.modelId;
      },
      get executionRole() {
        return self.executionRole;
      },
      get hasWakePoll() {
        return self.hasWakePoll;
      },
      get planReviewBudget() {
        return self.requestPlanReviewBudget();
      },
      get reasoningEffort() {
        return self.getReasoningEffort();
      },
      get providerId() {
        return self.providerId;
      },
      get maxToolRounds() {
        return self.maxToolRounds;
      },
      get hardMaxToolRounds() {
        return self.hardMaxToolRounds;
      },
      get batchApi() {
        return self.batchApi;
      },
      get explicitStepLimit() {
        return self.explicitStepLimit;
      },
      get permissionMode() {
        return self.permissionMode;
      },
      get schedules() {
        return self.schedules;
      },
      get sendTelegramFile() {
        return self.sendTelegramFile;
      },
      get externalAbortContext() {
        return self.externalAbortContext;
      },
      get pendingCalls() {
        return self.pendingCalls;
      },
      get councilManager() {
        return self.councilManager;
      },
      get crossTurnDedup() {
        return self._crossTurnDedup;
      },
      get readBudget() {
        return self._readBudget;
      },
      get priorWarningIdsInSession() {
        return self._priorWarningIdsInSession;
      },
      get sessionEEGuidance() {
        return self._sessionEEGuidance;
      },
      get flowReady() {
        return self._flowReady;
      },
      getAbortController: () => self.abortController,
      setAbortController: (c) => {
        self.abortController = c;
      },
      getSessionStartHookFired: () => self.sessionStartHookFired,
      setSessionStartHookFired: (v) => {
        self.sessionStartHookFired = v;
      },
      getPlanContext: () => self.planContext,
      setPlanContext: (v) => {
        self.planContext = v;
      },
      getResumeDigest: () => self._resumeDigest,
      setResumeDigest: (v) => {
        self._resumeDigest = v;
      },
      getActiveRunId: () => self._activeRunId,
      getPendingCwdNote: () => self._pendingCwdNote,
      setPendingCwdNote: (v) => {
        self._pendingCwdNote = v;
      },
      setPilActive: (v) => {
        self._pilActive = v;
      },
      setPilEnrichmentDelta: (n) => {
        self._pilEnrichmentDelta = n;
      },
      setCurrentCallId: (id) => {
        self._currentCallId = id;
      },
      setLastProviderOptionsShape: (shape) => {
        self._lastProviderOptionsShape = shape;
      },
      setLastPromptBreakdown: (b) => {
        self._lastPromptBreakdown = b;
      },
      setCompactedThisTurn: (v) => {
        self._compactedThisTurn = v;
      },
      getCompactedThisTurn: () => self._compactedThisTurn,
      getCompactionStats: () => self.getCompactionStats(),
      getContextProtection: () => self.getContextProtection(),
      reportTurnToolLoad: (chars) => {
        self._lastTurnToolChars = Number.isFinite(chars) && chars > 0 ? chars : 0;
        self._turnLoadOrdinal += 1;
        // Cold-first-turn instrument: record every turn whose load crosses the
        // reactive threshold, tagged with its ordinal. A later query counts what
        // fraction of threshold-crossing turns are ordinal 1 (the un-isolatable
        // cold turn) — the evidence that gates building an in-turn checkpoint.
        try {
          if (self.session && self._lastTurnToolChars >= getReactiveDelegationThresholdChars()) {
            // isolated = the heavy turn ran in a forked child (router SPAWN,
            // reactive escalation, or rotation), so the parent never held it.
            // The cold-first-turn HOLE is specifically coldFirstTurn && !isolated
            // — a turn-1 blow-up that landed in the parent because neither the
            // router nor reactive escalation caught it. Recording `isolated`
            // stops the metric from over-counting router-isolated heavy turns.
            const kind = self.sessionStore?.getSessionKind(self.session.id) ?? "conversation";
            const isolated = kind !== "conversation";
            logInteraction(self.session.id, "turn_tool_load", {
              data: {
                chars: self._lastTurnToolChars,
                ordinal: self._turnLoadOrdinal,
                coldFirstTurn: self._turnLoadOrdinal === 1,
                isolated,
                kind,
                threshold: getReactiveDelegationThresholdChars(),
              },
            });
          }
        } catch (err) {
          logger.debug("orchestrator", "turn_tool_load telemetry failed (best-effort)", {
            error: (err as Error)?.message,
          });
        }
      },
      setTurnUserGoalExcerpt: (v) => {
        self._turnUserGoalExcerpt = v;
      },
      setTurnAssistantReasoning: (v) => {
        self._turnAssistantReasoning = v;
      },
      appendTurnAssistantReasoning: (delta) => {
        self._turnAssistantReasoning = (self._turnAssistantReasoning + delta).slice(-400);
      },
      getTurnAssistantReasoning: () => self._turnAssistantReasoning,
      setPriorWarningIdsInSession: (s) => {
        self._priorWarningIdsInSession = s;
      },
      // Vision strip/proxy (message-processor.ts) rewrites each message one-to-one. Each
      // rewrite keeps the seq of the persisted original it stands for (ruling R6).
      setMessages: (m) => {
        if (m.length === self.conversation.length) {
          self.conversation.rebuild(
            m,
            m.map((_, i) => i),
          );
          return;
        }
        // Unreachable today (strip and proxyVision are 1:1 maps). Nulling the seqs
        // instead would silently break resume: the next compaction's firstKeptSeq
        // comes from them, and the pre-turn tail would vanish on reload.
        throw new Error(`setMessages: rewrite has ${m.length} messages, expected ${self.conversation.length}`);
      },
      requireProvider: () => self.requireProvider(),
      emitSubagentStatus: (s) => self.emitSubagentStatus(s),
      consultParentSession: async (question: string) => {
        if (!self.session) {
          return "No active session found to consult.";
        }
        const { getDatabase } = await import("../storage/db.js");
        const db = getDatabase();
        const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(self.session.id) as
          | { parent_session_id: string | null }
          | undefined;
        if (!row?.parent_session_id) {
          return "No parent session found to consult.";
        }
        const parentSessionId = row.parent_session_id;

        const { loadTranscriptState } = await import("../storage/transcript.js");
        const parentState = loadTranscriptState(parentSessionId);

        const { serializeConversation } = await import("./compaction.js");
        const serializedParent = serializeConversation(parentState.messages);

        const systemPrompt =
          `You are the Main Session of an AI coding assistant.\n` +
          `A child sub-session has been spawned to execute a sub-task and is requesting your advice/guidance.\n` +
          `Below is your conversation history (Main Session Context):\n\n` +
          `${serializedParent}\n\n` +
          `Provide clear, actionable guidance to resolve the child's query.`;

        const { generateTextStreamed } = await import("../providers/streamed-generate.js");
        const modelId = self.sessionStore?.getRequiredSession(parentSessionId).model;
        if (!modelId) throw new Error(`Parent session model is unavailable: ${parentSessionId}`);
        const runtime = resolveModelRuntime(modelId);

        // Stream + collect (NOT generateText): codex/oauth 400s non-stream requests.
        const result = await generateTextStreamed({
          model: runtime.model,
          system: systemPrompt,
          prompt: `Child Sub-session is stuck. Question:\n${question}`,
          abortSignal: combineAbortSignals(self.abortController?.signal, AbortSignal.timeout(30_000)),
          ...resolveTemperatureParam(runtime, 0.2),
          ...(runtime.providerOptions ? { providerOptions: runtime.providerOptions } : {}),
        });

        return result.text;
      },
      fireHook: (input, signal) =>
        self.fireHook(input as Parameters<Agent["fireHook"]>[0], signal) as ReturnType<
          MessageProcessorDeps["fireHook"]
        >,
      consumeBackgroundNotifications: () => self.consumeNotificationsForTurn(),
      initOAuthProvider: () => self._initOAuthProvider(),
      buildRecentTurnsSummary: () => self._buildRecentTurnsSummary(),
      estimateProjectSize: () => self._estimateProjectSize(),
      countFilesTouched: () => self._countFilesTouched(),
      getCompactionSettings: (cw) => self.getCompactionSettings(cw),
      compactForContext: (provider, system, cw, signal, settings, overflow) =>
        self.compactForContext(provider, system, cw, signal, settings, overflow),
      extendHardCeilingForAutoCompaction: () => self.extendHardCeilingForAutoCompaction(),
      postTurnCompact: (provider, system, cw, signal) => self.postTurnCompact(provider, system, cw, signal),
      runTask: (request, signal) => self.runTask(request, signal),
      runDelegation: (request, signal) => self.runDelegation(request, signal),
      readDelegation: (id, artifact) => self.readDelegation(id, artifact),
      sendDelegation: (id, message, replyTo, toolCallId, signal, writeScope) =>
        self.sendDelegation(id, message, replyTo, toolCallId, signal, writeScope),
      acceptDelegation: (input) => self.acceptDelegation(input),
      startCouncil: (input) => self.startCouncil(input),
      startPlanReview: (input, signal) => self.startPlanReview(input, signal),
      readPlanReview: (input) => self.readPlanReview(input),
      verifyWorkerEvidence: () => self.delegations.verifyWorkerEvidence(),
      deliverableReport: () => self.deliverableReport(),
      listDelegations: () => self.listDelegations(),
      killDelegation: (id) => self.killDelegation(id),
      drainSteerMessages: () => {
        const drained = self.steerDrain?.() ?? [];
        // One drain per prepareStep: a new one proves the previous request completed.
        self._steersInFlight = drained.map((m) => m.text);
        return drained;
      },
      appendMidTurnMessages: (msgs) => self.appendMidTurnMessages(msgs),
      appendCompletedTurn: (user, asst) => {
        self.appendCompletedTurn(user, asst);
        self.acknowledgeProcessedResults(asst);
      },
      discardAbortedTurn: (user) => self.discardAbortedTurn(user),
      recordUsage: (usage, source, model, shape) => self.recordUsage(usage, source, model, shape),
      noteDeliberateCompaction: () => self.noteCacheCompaction(),
      askToolApproval: async (info, signal) => {
        const h = self._toolApprovalHandler;
        if (!h || signal?.aborted) {
          logger.warn("orchestrator", "askToolApproval: no approval decision possible — not running the tool", {
            toolName: info.toolName,
            toolCallId: info.toolCallId,
            reason: h ? "turn aborted" : "no approval handler registered",
          });
          return "no-approver";
        }
        // Hold both watchdogs open while the human decides (see interactive-pause.ts).
        beginInteractivePause();
        try {
          return await h(info, signal);
        } catch (err) {
          logger.error("orchestrator", "askToolApproval handler crashed — not running the tool", {
            toolName: info.toolName,
            toolCallId: info.toolCallId,
            error: err,
          });
          return "no-approver";
        } finally {
          endInteractivePause();
        }
      },
      askToolLoopContinue: async (info) => {
        const h = self._toolLoopCapHandler;
        if (!h) return "stop";
        try {
          return await h(info);
        } catch (err) {
          logger.error("orchestrator", "askToolLoopContinue crashed", { error: err });
          return "stop";
        }
      },
      askSafetyOverride: async (info) => {
        const h = self._safetyOverrideHandler;
        if (!h) {
          logger.warn(
            "orchestrator",
            `askSafetyOverride called but no handler registered — blocking ${info.kind}: ${info.reason}`,
          );
          return { action: "block" };
        }
        try {
          return await h(info);
        } catch (err) {
          logger.error("orchestrator", "askSafetyOverride crashed", { error: err });
          return { action: "block" };
        }
      },
      resolveAskUserJobTitle: (id) => self.delegations.ownedJobTitle(id),
      askUser: async (info) => {
        const h = self._askUserHandler;
        if (!h) {
          logger.warn("orchestrator", "askUser called but no handler registered — returning dismissed sentinel");
          return ASK_USER_DISMISSED;
        }
        // Hold both watchdogs open while the human answers (see interactive-pause.ts).
        beginInteractivePause();
        try {
          return await h(info);
        } catch (err) {
          logger.error("orchestrator", "askUser crashed", { error: err });
          return ASK_USER_DISMISSED;
        } finally {
          endInteractivePause();
        }
      },
      enterIdeal: (idea: string) => {
        // Feature B2 — record a pending product-loop request. processMessage
        // dispatches runProductLoopV1 after the current turn's tool phase ends.
        self._pendingEnterIdeal = { idea };
      },
      runCouncilV2: (msg, opts) => self.runCouncilV2(msg, opts),
      processMessage: (msg, obs, imgs) => self.processMessage(msg, obs, imgs),
      processMessageBatchTurn: (args) => self.processMessageBatchTurn(args),
    };
  }

  // ========================================================================
  // processMessage body extracted into MessageProcessor (Phase 12.4).
  // The single original implementation now lives in
  // `src/orchestrator/message-processor.ts`. The thin wrapper above is the
  // only entry point.
  // ========================================================================

  // ========================================================================
  // Private helper methods — summary, estimation, verify
  // ========================================================================

  private _buildRecentTurnsSummary(): string | null {
    if (this.conversation.length < 2) return null;
    const recent = this.conversation.view().slice(-6);
    const parts: string[] = [];
    for (const msg of recent) {
      if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "tool") continue;

      let text = "";
      if (msg.role === "tool") {
        text = Array.isArray(msg.content)
          ? msg.content.map((p: any) => (typeof p.result === "string" ? p.result : JSON.stringify(p.result))).join(" ")
          : typeof msg.content === "string"
            ? msg.content
            : JSON.stringify(msg.content);
      } else {
        text =
          typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content
                  .filter((p: { type: string }) => p.type === "text")
                  .map((p: { type: string; text?: string }) => p.text ?? "")
                  .join("")
              : "";
      }

      if (!text) continue;
      const snippet = text.length > 300 ? `${text.slice(0, 297)}...` : text;
      parts.push(`[${msg.role}]: ${snippet.replace(/\n/g, " ")}`);
    }
    return parts.length > 0 ? parts.join(" | ") : null;
  }

  /**
   * How much source code is in this working tree, as a ROUTING input — the bucket
   * reaches the EE router's classify prompt as `project=<size>` via
   * `message-processor.ts` → `decide(...)`.
   *
   * The walk itself lives in `project-size.ts`, which owns the full rationale: the
   * predicate used to be an inline extension regex with no `.cs`, so
   * `tcis-libraries/src` (1717 `.cs`) was reported `small`. It now asks
   * `language-registry.ts`.
   */
  private _estimateProjectSize(): ProjectSize | null {
    try {
      return estimateProjectSizeAt(this.bash.getCwd());
    } catch (err) {
      // No Silent Catch: this used to be a bare `catch { return null; }`, so an
      // unreadable directory produced the same null as "there is no src/" and the
      // router simply got no size signal with nothing anywhere saying why.
      logger.warn("orchestrator", "[orchestrator] project-size estimate failed — routing gets no size signal", {
        operation: "_estimateProjectSize",
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
      return null;
    }
  }

  private _countFilesTouched(): number {
    let count = 0;
    for (const msg of this.conversation.view()) {
      if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if ((part as { type: string }).type === "tool-call") {
          const tc = part as { type: string; toolName?: string; args?: Record<string, unknown> };
          if (tc.toolName === "write_file" || tc.toolName === "edit_file" || tc.toolName === "bash") count++;
        }
      }
    }
    return count;
  }

  private requireProvider(): LegacyProvider {
    if (!this.provider) {
      if (this._subscriptionLoginUnloadable) {
        throw new Error(
          `API key required. The ${this.providerId} subscription login could not be loaded (its token file is unreadable or expired); ` +
            `run \`muonroi-cli keys login ${this.providerId}\` to sign in again, or add an API key.`,
        );
      }
      // A custom provider's key lives only in its own variable; /providers K stores official keys.
      const custom = (ALL_PROVIDER_IDS as readonly string[]).includes(this.providerId)
        ? undefined
        : getCustomProvider(this.providerId);
      if (custom) {
        throw new Error(
          `API key required. Custom provider '${custom.name}' reads its key from the ${custom.apiKeyEnv} environment variable, ` +
            `which is not set; press K on its row in /providers, or set the variable (e.g. in ~/.muonroi-cli/.env).`,
        );
      }
      throw new Error("API key required. Add an API key to continue.");
    }

    return this.provider;
  }

  /**
   * One-shot async init: upgrades the OpenAI provider to use OAuth tokens when
   * stored tokens are available and no explicit API key was supplied by the user.
   * Called at the start of processMessage so the first real LLM call benefits
   * from OAuth without requiring a sync constructor change.
   *
   * Idempotent: skips on second call and for non-OpenAI providers.
   * Fail-closed (F0): a subscription-token check that throws is rethrown (and the
   * one-shot latch re-armed); a login whose tokens will not load, or a sentinel /
   * deferred switch with no policy-approved key, leaves `provider` null so the
   * turn fails locally with the missing-key error instead of sending a held or
   * sentinel key.
   */
  private async _initOAuthProvider(): Promise<void> {
    if (this._oauthInitDone) return;
    this._oauthInitDone = true;
    if (this.authMode === "api-key") return;
    this._subscriptionLoginUnloadable = false;

    // Re-resolve auth for the CURRENT provider. Runs when either:
    //  (a) no explicit API key / the "oauth" sentinel is held — OAuth may
    //      apply (the boot wizard in src/index.ts uses the literal "oauth" to
    //      mean "no key but OAuth tokens exist"); OR
    //  (b) setModel deferred provider construction on a provider switch
    //      (this.provider === null) — the PREVIOUS provider's key was cleared
    //      and must be re-resolved from the NEW provider's own credentials.
    const providerDeferred = this.provider === null;
    const keyIsSentinelOrEmpty = !this.apiKey || this.apiKey === "oauth";
    // Only the literal sentinel is poisonous on the wire; an EMPTY key may belong
    // to a keyless provider (ollama) whose constructor provider must stay.
    const sentinelHeld = this.apiKey === "oauth";

    try {
      const { listOAuthProviderIds, getOAuthProviderConfig } = await import("../providers/auth/registry.js");
      const ids = await listOAuthProviderIds();
      const oauthCapable = ids.includes(this.providerId);

      // Subscription stays primary; a held API key remains a backup.
      let hasOAuthTokens = false;
      if (oauthCapable) {
        try {
          const cfg = await getOAuthProviderConfig(this.providerId);
          const tokens = cfg ? await cfg.loadTokensWithRefresh() : null;
          hasOAuthTokens = !!tokens?.accessToken;
        } catch (error) {
          logger.file("warn", "orchestrator", `[auth] subscription token check failed: ${(error as Error).message}`);
          throw error;
        }
      }

      // Login exists but its tokens would not load (corrupt / half-written /
      // locked token file, or the OAuth module failed to load): the held key
      // was never policy-checked and must not stay primary. Re-resolve it from
      // the policy store; with none, drop the provider so the next call fails
      // loudly instead of authenticating with an ambient key.
      if (
        !hasOAuthTokens &&
        !keyIsSentinelOrEmpty &&
        isOAuthCapableProvider(this.providerId) &&
        (await providerHasSubscriptionLogin(this.providerId))
      ) {
        logger.file(
          "warn",
          "orchestrator",
          `[auth] ${this.providerId}: subscription login present but its tokens did not load; ignoring the held key`,
        );
        const policyKey = await loadKeyForProvider(this.providerId).catch((error: unknown) => {
          logger.file("debug", "orchestrator", `[auth] no policy-approved key: ${(error as Error).message}`);
          return undefined;
        });
        if (policyKey) {
          this.apiKey = policyKey;
          this.provider = createProvider(this.providerId, policyKey, this.baseURL ?? undefined, this.authMode);
        } else {
          this.apiKey = "oauth";
          this.provider = null;
          this._subscriptionLoginUnloadable = true;
        }
        return;
      }

      // Nothing to do only when: no OAuth token, a real key is held, and the
      // provider was not deferred by a model switch.
      if (!hasOAuthTokens && !providerDeferred && !keyIsSentinelOrEmpty) return;

      // OAuth path: inject subscription tokens as Bearer headers. Taken ONLY when
      // a token exists (it overrides a held key). With no token — even for an
      // OAuth-capable provider holding no real key — the API-key path below
      // resolves the policy-approved key: the OAuth branch there built a keyless
      // factory that was also registered for the council and broke every
      // API-key-only user on a provider switch (F0 I1).
      if (oauthCapable && hasOAuthTokens) {
        const effectiveBaseURL =
          this.baseURL &&
          this.baseURL !== (await import("../providers/endpoints.js").then((m) => m.apiBaseFor("anthropic")))
            ? this.baseURL
            : undefined;
        // F0: with a subscription login, the backup key comes ONLY from the
        // policy-checked store (CLI-stored keys). A held this.apiKey may be an
        // ambient MUONROI_API_KEY / env value (e.g. the Telegram Agent) and must
        // never become the silent subscription-fallback backup.
        // (Without tokens, this path is only reached with no real key held, so
        // there is no held key to forward either way.)
        let backupKey: string | undefined;
        if (hasOAuthTokens) {
          backupKey = await loadKeyForProvider(this.providerId).catch((error: unknown) => {
            logger.file("debug", "orchestrator", `[auth] no policy-approved backup key: ${(error as Error).message}`);
            return undefined;
          });
          if (!backupKey) backupKey = undefined;
        }
        const result = await createProviderFactoryAsync(this.providerId, {
          baseURL: effectiveBaseURL ?? undefined,
          apiKey: backupKey,
        });
        if (hasOAuthTokens && !keyIsSentinelOrEmpty) {
          // Drop a held non-policy key so nothing downstream re-uses it.
          this.apiKey = backupKey ?? "oauth";
        }
        if (keyIsSentinelOrEmpty) {
          try {
            this.apiKey = await loadKeyForProvider(this.providerId);
          } catch (error) {
            logger.file("debug", "orchestrator", `[auth] subscription has no backup key: ${(error as Error).message}`);
            this.apiKey = "oauth";
          }
        }
        this.provider = result.factory;
        return;
      }

      // API-key path: resolve THIS provider's own stored key. Reached when the
      // provider isn't OAuth-capable, or when a provider switch deferred
      // construction (we must swap in the NEW provider's key — never reuse the
      // previous provider's, which 401'd on every TUI provider switch). If no
      // key exists for a deferred switch, leave the provider null so
      // requireProvider() surfaces a clear "API key required".
      try {
        const key = await loadKeyForProvider(this.providerId);
        if (key) {
          this.apiKey = key;
          const staleBaseURL = isAnyProviderApiBase(this.baseURL) && this.baseURL !== apiBaseFor(this.providerId);
          if (staleBaseURL) this.baseURL = null;
          this.provider = createProvider(this.providerId, key, this.baseURL ?? undefined, this.authMode);
        } else if (providerDeferred || sentinelHeld) {
          this.provider = null;
          if (sentinelHeld) this.apiKey = null;
        }
      } catch (err) {
        // ProviderKeyMissingError (or keychain failure) — no usable key. For a
        // deferred provider switch, null the provider so the next turn fails
        // loudly ("API key required") instead of 401-ing on a wrong/sentinel
        // key. A held "oauth" sentinel is treated the same way (F0: it must never
        // go out as `Bearer oauth`). For a non-deferred EMPTY-key case, leave the
        // existing provider untouched (fail-open, as before).
        if (providerDeferred || sentinelHeld) {
          // A sentinel ("oauth") or empty key must never reach the wire as
          // `Bearer oauth`: with no policy-approved key the turn fails locally.
          console.error(
            `[orchestrator] no API key for provider '${this.providerId}'${
              providerDeferred ? " after model switch" : ""
            }: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.provider = null;
          if (sentinelHeld) this.apiKey = null;
        }
      }
    } catch (error) {
      this._oauthInitDone = false;
      logger.file(
        "warn",
        "orchestrator",
        `[auth] initialization failed for ${this.providerId}: ${(error as Error).message}`,
      );
      throw error;
    }
  }

  async detectVerifyRecipe(settings?: SandboxSettings, abortSignal?: AbortSignal): Promise<VerifyRecipe | null> {
    const cwd = this.bash.getCwd();
    const effectiveSettings = settings ?? this.bash.getSandboxSettings();

    // Primary: LLM verify-detect turn — a codebase-aware, richer recipe.
    let llmRecipe: VerifyRecipe | null = null;
    try {
      const result = await this.runTaskRequest(
        {
          agent: "verify-detect",
          description: "Detect verification recipe",
          prompt: buildVerifyDetectPrompt(cwd, effectiveSettings),
        },
        undefined,
        abortSignal,
      );
      if (result.success && result.output) {
        const maybeJson = extractJsonObject(result.output);
        if (maybeJson) llmRecipe = normalizeVerifyRecipe(JSON.parse(maybeJson));
      }
    } catch (err) {
      console.error(`[orchestrator] verify-detect turn failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (llmRecipe) return llmRecipe;

    // Deterministic fallback: an existing repo with a recognizable manifest
    // (package.json test script, *.sln, pyproject, …) yields a reliable recipe
    // WITHOUT an LLM. This stops CB-3 from false-halting an in-place /ideal
    // migration with the "Recovery options" card purely because the flaky
    // verify-detect model returned no parseable JSON (root cause of the
    // existing-repo implementation-reachability halt). Only trusted when the
    // profiler recognizes the ecosystem AND found real test commands.
    try {
      const profile = inferVerifyProjectProfile(cwd, effectiveSettings);
      if (shouldTrustDeterministicRecipe(profile.recipe)) {
        return profile.recipe;
      }
    } catch (err) {
      console.error(
        `[orchestrator] deterministic verify-recipe fallback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }

  // A1 audit (2026-09-18): this method unconditionally creates AND unconditionally
  // nulls `this.abortController` — the same defect class fixed in
  // message-processor.ts's `run()` and tool-engine.ts's `executeToolEngine()`
  // (both now guard on an `ownsController` flag so a nested call never
  // replaces/clears an owner's controller). It is left AS-IS here because,
  // verified by a repo-wide search, `runVerify(` has ZERO call sites anywhere
  // in this repository outside its own definition — the `/verify` slash name
  // is reserved in src/ui/app.tsx's command list but nothing dispatches to
  // this method, and both the sprint-runner verify stage
  // (`runVerifyWithWatchdog` → `runVerifyOrchestration` directly, its OWN local
  // `AbortController`) and the `/verify` CLI path go straight to
  // `runVerifyOrchestration` without ever going through `Agent.runVerify()`.
  // `continueAsCouncil`'s regression test (src/scaffold/__tests__/continue-as-council.spec.ts)
  // independently confirms this method was deliberately severed from that
  // caller to avoid re-entering CB-3. INVARIANT: if this method is ever wired
  // up as a nested call under an owned run (e.g. called from within
  // `runProductLoopV1`/`processMessage`), it MUST adopt the same
  // `ownsController` guard used in message-processor.ts/tool-engine.ts before
  // that wiring ships — otherwise it will orphan the owner's abort signal.
  async runVerify(onProgress?: (detail: string) => void, abortSignal?: AbortSignal): Promise<ToolResult> {
    this.abortController = new AbortController();
    const signal = abortSignal ?? this.abortController.signal;
    const userModelMessage: ModelMessage = { role: "user", content: "/verify" };
    this.conversation.append(userModelMessage, null);

    try {
      await this.consumeBackgroundNotifications();
      const result = await runVerifyOrchestration(this, { onProgress, abortSignal: signal });
      const assistantText = result.output || result.error || "Verification completed.";
      this.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: assistantText }]);
      return result;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const failureText = signal.aborted ? "Verification aborted." : `Verification failed: ${msg}`;
      this.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: failureText }]);
      return { success: false, output: failureText };
    } finally {
      if (this.abortController?.signal === signal) {
        this.abortController = null;
      }
    }
  }
}

function isTransientError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("fetch failed") ||
    msg.includes("rate limit") ||
    msg.includes("429") ||
    msg.includes("503") ||
    msg.includes("502") ||
    msg.includes("network") ||
    msg.includes("timeout") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused")
  );
}
