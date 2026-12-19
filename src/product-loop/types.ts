import type { CouncilLLM, PreflightResponder } from "../council/types.js";
import type { ToolResult, VerifyRecipe } from "../types/index.js";
import type { WorkflowKind } from "../workflow/types.js";
import type { VerifyVerdict } from "./verify-result.js";

export type { WorkflowKind };

export type RoleSlot = "PO" | "Architect" | "Implementer" | "Tester" | "Reviewer" | "Customer";

export interface ProductSpec {
  idea: string;
  persona: string;
  mvp: string[];
  phase2: string[];
  architecture: string;
  ioContract: string;
  folderStructure: string;
  sprintEstimate: number;
  costEstimate: number;
  stack?: string;
  createdAt: Date;
}

export type DoneCondition =
  | "engineering_floor"
  | "evidence_regex"
  | "weighted_score"
  | "assumption_ledger"
  | "customer_debate"
  | "user_approval";

export interface Criterion {
  id: string;
  status: "met" | "partial" | "unmet";
  evidence?: string;
  sprint?: number;
  evidenceValid?: boolean;
}

export interface IterationState {
  sprintN: number;
  stage: string;
  scoreBefore: number;
  scoreAfter: number;
  criteriaMet: number;
  criteriaPartial: number;
  criteriaUnmet: number;
  /** Total criteria evaluated this sprint. Optional for back-compat with older
   * persisted iterations; when present it fixes the phase-runner exit ratio + the
   * sprint-review "met X/Y" count that previously read undefined. */
  totalCriteria?: number;
  costUsd: number;
  lastVerifyResult: string;
  /** Alias of costUsd kept for circuit-breaker history adapters (CB-1 reads actualCost). */
  actualCost?: number;
  /** Alias of scoreAfter for CB-2 history adapters. */
  score?: number;
  crashed?: boolean;
  retryOf?: number;
  /**
   * Carry-over focus for the NEXT sprint when this one did not satisfy the
   * done-gate: the failed-condition focus (feedback-routing) plus any plan
   * deviations that survived the adherence review. The phase-runner adapter
   * threads this into the next sprint's `carryOver` so each iteration continues
   * the specific unmet / risky parts instead of restarting blind — the mechanism
   * behind "spawn to continue the risk parts → finished product after N sprints".
   * Absent when the sprint passed.
   */
  nextFocus?: string;
}

export interface DoneVerdict {
  pass: boolean;
  failedCondition?: DoneCondition;
  reason?: string;
  score: number;
}

export interface ProductRunManifest {
  idea: string;
  /**
   * Only when the user typed `--max-sprints N`. Absent = no sprint ceiling:
   * `/ideal` has no limits (user decision). There is no spend cap field —
   * manifests written before that change still carry a `CapUsd:` line, which
   * `readManifest` ignores.
   */
  maxSprints?: number;
  doneThreshold: number;
  stack?: string;
  createdAt: Date;
  doneAt?: Date;
  verdict?: DoneVerdict;
  aborted?: boolean;
}

export interface ProductStatusCardData {
  sprintN: number;
  /** Only when the user typed `--max-sprints N`; `/ideal` has no sprint ceiling otherwise. */
  totalSprints?: number;
  /** Measured spend so far. There is no cap to show it against: `/ideal` has no spend limit. */
  costSpent: number;
  criteriaMet: number;
  criteriaPartial: number;
  criteriaUnmet: number;
  currentStage: string;
  /**
   * Per-sprint snapshot of (met, total) so the renderer can draw a
   * met-ratio sparkline showing whether the run is converging on done
   * across sprints. Optional — older callers can omit and the card
   * just hides the sparkline row.
   */
  criteriaHistory?: Array<{ sprintN: number; met: number; total: number }>;
  /**
   * Per-sprint cumulative cost so the renderer can draw a burndown
   * (or burn-up). Optional.
   */
  costHistory?: Array<{ sprintN: number; cumulativeUsd: number }>;
}

export type Stage = "idle" | "discover" | "gather" | "research" | "scoping" | "approved" | "halted" | "error";

export interface DriverContext {
  runId: string;
  flowDir: string;
  idea: string;
  /**
   * The session's model id (this.modelId from orchestrator). Used to resolve
   * the council leader model and participant roster via resolveLeaderModelDetailed
   * + resolveParticipants. MUST NOT be a role string like "leader".
   */
  sessionModelId: string;
  llm: import("../council/types.js").CouncilLLM;
  flags: {
    /** @deprecated Ignored — `/ideal` has no spend cap. Still accepted so existing callers type-check. */
    maxCost?: number;
    /** Sprint ceiling only when the user typed `--max-sprints N`; absent = none. */
    maxSprints?: number;
    doneThreshold: number;
    stack?: string;
    /** @deprecated Ignored — `/ideal` has no token budget. */
    budgetTokens?: number;
  };
  respondToQuestion: import("../council/types.js").QuestionResponder;
  respondToPreflight: import("../council/types.js").PreflightResponder;
  /**
   * Working directory of the host project. Used by sprint-runner to detect
   * the verify recipe and to anchor council planning context.
   */
  cwd?: string;
  /**
   * Chat session id from the orchestrator (sessions.id in the DB). Used as the
   * first argument to logInteraction so FK constraints are satisfied.
   * When not provided (unit tests, detached runs) interaction rows go to the
   * sessionless JSONL sink tagged with runId; runId is never used as a session FK.
   */
  sessionId?: string;
  /**
   * Bridge into the orchestrator's tool-execution loop. Sprint-runner pipes
   * the council plan through this fn during the implement stage so the same
   * tools / EE intercept / posttool hooks fire as for ordinary chat turns.
   *
   * Optional because legacy tests for the FSM driver still construct ctx
   * without it; sprint-runner enforces presence at call time.
   */
  processMessageFn?: (message: string) => AsyncGenerator<import("../types/index.js").StreamChunk, void, unknown>;
  /**
   * Bridge into the orchestrator's ISOLATED task-runner (Agent.runTaskRequest →
   * StreamRunner). Unlike processMessageFn — which appends to the shared
   * top-level context and therefore inherits the (large) council-debate history —
   * each call here runs in a FRESH, budget-capped (getSubAgentBudgetChars) child
   * context with independent in-loop compaction, and returns a compact ToolResult
   * summary instead of streaming into the parent. Sprint-runner uses this for the
   * implement stage so the impl never inherits the debate context (which caused a
   * live ctx-overflow wedge). Optional: legacy/test drivers omit it → sprint-runner
   * falls back to processMessageFn.
   */
  runIsolatedTask?: (
    request: import("../types/index.js").TaskRequest,
    opts?: {
      /**
       * Per-call cancellation. The sprint's total-elapsed deadline
       * (`withIsolatedImplDeadline`) aborts this when it gives up, so the child
       * actually STOPS instead of running on un-awaited — the measured leak was
       * 220s / 32 extra steps / 29.8% of a run's spend after it was declared dead.
       */
      abortSignal?: AbortSignal;
      /** Per-tool activity from the child; the deadline uses it to report what it observed. */
      onActivity?: (detail: string) => void;
    },
  ) => Promise<import("../types/index.js").ToolResult>;
  /**
   * Optional bridge for verify-recipe detection. Mirrors `Orchestrator.detectVerifyRecipe`.
   * If absent, sprint-runner uses a deterministic fallback based on the inferVerifyProjectProfile
   * heuristic.
   */
  detectVerifyRecipe?: () => Promise<import("../types/index.js").VerifyRecipe | null>;
  /**
   * P5 opt-out: when true, the discover phase skips cross-run memory loading
   * even if prior runs exist in this workspace. Used for greenfield starts
   * where prior context would be misleading rather than helpful.
   */
  skipPriorContext?: boolean;
  /**
   * Intent detection trace from Layer 1. When present and targetFramework is
   * "muonroi-building-block", loop-driver injects BB context before council debate.
   */
  _intentTrace?: import("../pil/types.js").IntentDetectionTrace | null;
  /**
   * Sufficiency gap signals from PIL Layer 1. When non-empty, the dispatcher
   * forced the Council path because the prompt lacked context (no file ref,
   * vague product noun, etc.). The driver seeds AskCard discovery questions
   * for each missing category.
   */
  sufficiencyMissing?: readonly import("../pil/layer1-intent.js").SufficiencyMissing[];
  /**
   * Feature A — conversation handoff into /ideal. When the user discussed a
   * topic in chat and then ran `/ideal <vague reference>` (or entered ideal via
   * NL/tool), the orchestrator captures a recent-turns summary and threads it
   * here. loop-driver PREPENDS it to its local conversationContext (under a
   * "Prior conversation" heading) so the clarifier + council debate inherit the
   * discussion instead of re-interviewing from scratch. Augments — never
   * overwrites — the repo audit + discovery context. The `idea` stays the
   * user's literal text; this rides a separate channel.
   */
  conversationContext?: string;
  /**
   * S4 — the run's real abort signal: `this.abortController.signal` from
   * `Orchestrator.runProductLoopV1` (`orchestrator.ts`), the SAME controller
   * that already gates `ctx.runIsolatedTask` calls (merged internally via
   * `combineAbortSignals`) and the top-level `/ideal` generator's own
   * `for await` teardown. Optional because legacy/test drivers omit it, in
   * which case anything gated on it (the S4 verify-fix loop) simply never
   * observes an abort through this channel — it still tears down normally
   * when the generator chain itself is torn down by the consumer.
   */
  abortSignal?: AbortSignal;
}

export interface DriverResult {
  runId: string;
  stage: Stage;
  success: boolean;
  reason?: string;
  /**
   * Human-readable expansion of `reason`, for the terminal chunk the caller
   * yields before returning. `reason` stays a stable machine code (callers and
   * forensics match on it); `detail` carries the sentence a user can act on
   * (e.g. which provider ceiling truncated the synthesis). Optional — bails
   * without one fall back to `reason`.
   */
  detail?: string;
}

export interface DoneGateContext {
  lastVerify?: ToolResult;
  /**
   * The ALREADY-ADJUDICATED verify verdict, when the caller has one.
   *
   * `lastVerify` is the raw sub-agent ToolResult, and re-parsing it here reads
   * only the model's narration — it cannot see the deterministic verify floor's
   * exit codes, which run afterwards in sprint-runner. That blind spot is why
   * an upgraded verdict (floor green, model silent) has to travel as a value:
   * without it the floor could upgrade the sprint's verdict and the done-gate
   * would still score `engineering_floor` from the same un-adjudicated string.
   *
   * Optional so legacy callers (tests, scripts) keep the parse-it-yourself
   * behaviour unchanged.
   */
  verifyVerdict?: VerifyVerdict;
  recipe: VerifyRecipe | null;
  criteria: Criterion[];
  history: IterationState[];
  roleAssignments: Map<RoleSlot, { modelId: string; provider: string; tier?: string }>;
  doneThreshold?: number;
  llm: CouncilLLM;
  respondToPreflight: PreflightResponder;
  /**
   * P6: location of the assumption ledger so condition #6 can read the
   * current set of unresolved high-confidence assumptions. Optional so
   * legacy callers (tests, scripts) that don't touch the ledger still
   * compile — the condition becomes a no-op when absent.
   */
  flowDir?: string;
  runId?: string;
}

// ===== Discovery (B+C spec) =====

export type ProductTypeT = "saas" | "internal-tool" | "consumer-app" | "b2b-platform" | "marketplace" | "other";

export type PlatformT =
  | "web"
  | "mobile-ios"
  | "mobile-android"
  | "desktop-win"
  | "desktop-mac"
  | "desktop-linux"
  | "cli";

export type ScaleT = "1-100" | "100-1k" | "1k-100k" | "100k-1M" | "1M+";

export type BackendArchT = "monolith" | "modular-monolith" | "microservices" | "serverless" | "none";

// "none" = the product needs no persistent storage (a stateless CLI/tool/filter).
// Without it the recommender was forced to rank among the DB strategies and
// mis-recommended "greenfield" for stateless products (F7).
export type DbModeT = "none" | "greenfield" | "existing-schema" | "migrate-from";

export type FeLibraryT = "shadcn" | "radix" | "headlessui" | "none";

export interface AudienceCtx {
  persona: string;
  scale: ScaleT;
  geography: string;
}

export interface BackendStackCtx {
  language: string;
  framework: string;
  runtime?: string;
}

export interface DbStrategyCtx {
  mode: DbModeT;
  engine: string;
  notes?: string;
}

export type AgentHarnessT = "core" | "react" | "angular" | "opentui" | "none";

export interface FrontendApproachCtx {
  library: FeLibraryT;
  framework: "next" | "vite-react" | "svelte" | "none";
  agentHarness?: AgentHarnessT;
}

export interface DeploymentCtx {
  target: "self-host" | "cloud" | "hybrid";
  provider?: string;
  ciCd?: string;
}

export interface DiscoveryContext {
  productType: ProductTypeT;
  targetPlatform: PlatformT[];
  audience: AudienceCtx;
  backendArchitecture: BackendArchT;
  backendStack: BackendStackCtx;
  dbStrategy: DbStrategyCtx;
  frontendApproach?: FrontendApproachCtx;
  baStatus?: "complete" | "partial" | "none";
  designStatus?: "system-exists" | "mockups-only" | "none";
  deployment?: DeploymentCtx;
}

export interface RecommendationEntry {
  chosen: any;
  alternatives: any[];
  rationale: string;
  source: "leader" | "council" | "user-only";
  debateRef?: string;
  tiebreakUsed?: boolean;
  synthFailed?: boolean;
}

export interface UserOverrideEntry {
  seq: number;
  timestampUtc: string;
  field: string;
  from: any;
  to: any;
  reason: string;
}

export type ClassificationT = "greenfield" | "existing" | "ambiguous";

export interface ManifestDetection {
  file: string;
  type: "package.json" | "Cargo.toml" | "go.mod" | "pyproject.toml" | "csproj" | "pom.xml" | "build.gradle";
  weight: number;
  inferredLang: string;
  inferredFrameworks: string[];
}

export interface ExistingProjectSignals {
  isGitRepo: boolean;
  hasCommitHistory: boolean;
  srcFileCount: number;
  manifests: ManifestDetection[];
  languages: string[];
  frameworks: string[];
  classification: ClassificationT;
}

export interface ProjectContext {
  version: 1;
  schemaName: "project-context";
  generatedAt: string;
  idea: string;
  detection: ExistingProjectSignals;
  context: DiscoveryContext;
  /**
   * Agent-driven interview output. When the gather phase runs the unified
   * clarifier (the same LLM-generates-its-own-questions engine `/council`
   * uses — see runGatherPhase), it produces a rich `ClarifiedSpec` directly
   * instead of the fixed-question `DiscoveryContext`. Stashed here (plain data,
   * JSON round-trips through project-context.md) so `clarifiedSpecFromContext`
   * can return the real LLM-synthesized successCriteria/constraints/scope
   * verbatim rather than re-deriving a thin 2-item spec from persona+scale.
   * Absent on the legacy fixed-question path (MUONROI_IDEAL_AGENT_INTERVIEW=0).
   */
  clarified?: import("../council/types.js").ClarifiedSpec;
  recommendations: {
    byField: Record<string, RecommendationEntry>;
    constraints: {
      fePolicy: "headless-ui-only";
      feEnforced: boolean;
    };
  };
  userOverrides: UserOverrideEntry[];
}

export type DiscoveryPhase = "interview" | "awaiting-artifact-write" | "done";

export interface DiscoveryState {
  version: 1;
  phase: DiscoveryPhase;
  classification: ClassificationT;
  prefillSource: { fromDetection: string[]; fromPrompt: string[] };
  questionsAsked: string[];
  questionsAnswered: string[];
  currentQuestion?: string;
  answers: Partial<DiscoveryContext>;
  recommendations: Record<string, RecommendationEntry>;
  userOverrides: UserOverrideEntry[];
  userGatePassed: boolean;
  cumulativeRecommenderCostUsd: number;
}

// ── Subsystem E (Phase Orchestrator) ────────────────────────────────────────

export interface Phase {
  id: string;
  name: string;
  goal: string;
  successCriteria: string[];
  scope: string;
  exitCondition: { type: "criteria-threshold"; min: number };
  dependsOn: string[];
  maxSprints: number;
}

export interface PhasePlanArtifact {
  version: 1;
  generatedAt: string;
  phases: Phase[];
}

/**
 * N4(c) — "failed" is distinct from "blocked". `blocked` means a dependency has
 * not cleared; `failed` means this phase ran its sprints and ended BELOW its own
 * `exitCondition.min`. Before this existed, `runPhases` marked every phase
 * "done" once its sprint loop ended for any reason, so a phase that scored 0.00
 * with verify FAIL on both sprints still satisfied `dependsOn` for the next one.
 */
export type PhaseStatus = "pending" | "in-progress" | "done" | "blocked" | "failed";

export interface PhasePlanState {
  version: 1;
  currentPhaseId: string | null;
  phasesStatus: Record<string, PhaseStatus>;
  lastActivityUtc: string;
}

export interface LessonsLearned {
  wentWell: string[];
  toImprove: string[];
  nextSprintFocus: string;
}

export interface StandupOutcome {
  blockers: string[];
  decisions: string[];
  nextStep: string;
}

export interface CustomerDecision {
  seq: number;
  timestampUtc: string;
  phaseId: string;
  sprintN: number;
  verdict: "accept" | "reject" | "abort";
  feedback?: string;
}

export interface PhaseHistoryEntry {
  phaseId: string;
  exitedAtUtc: string;
  exitSummary: string;
  sprintsExecuted: number;
  criteriaMetCount: number;
}

export interface PhaseDigestEntry {
  sprintN: number;
  timestampUtc: string;
  lessonText: string;
}

// ── Halt chunk (Task 5.1) ────────────────────────────────────────────────────

/**
 * An actionable recovery choice surfaced alongside a halt chunk.
 * The UI (Task 5.2) wires each id to a concrete handler.
 */
export interface RecoveryOption {
  /**
   * Stable key. Used by the UI to wire actions.
   *   - CB-3 halt (no recipe): init_new | point_to_existing | continue_as_council
   *   - Sprint break (A): resume | retry | skip_verify | abort
   */
  id: "init_new" | "point_to_existing" | "continue_as_council" | "resume" | "retry" | "skip_verify" | "abort";
  /** Label shown in the recovery card. */
  label: string;
  /** One-line user-facing description of what choosing this does. */
  description: string;
}

/**
 * Yielded by sprint-runner when a circuit breaker (currently CB-3) prevents
 * the sprint from starting. Replaces the previous throw so the TUI can render
 * an actionable recovery card rather than crashing with an opaque message.
 */
export interface HaltChunk {
  type: "halt";
  /**
   * CB-3 emits "no_recipe" / "zero_coverage"; product-loop emits
   * "budget_exhausted" when --budget-tokens trips; "sprint_failed" (A) when a
   * sprint breaks mid-run (thrown implement/verify error, cap breach, etc.).
   */
  reason: "no_recipe" | "zero_coverage" | "budget_exhausted" | "sprint_failed";
  /** Optional human-readable detail rendered alongside the recovery card. */
  detail?: string;
  /**
   * A — the run this halt belongs to. Lets the recovery card auto-wire
   * Resume/Retry/Abort to `/ideal <action> <runId>` without the user knowing
   * (or typing) the runId. Set on "sprint_failed" halts.
   */
  runId?: string;
  /** A — the sprint number that broke, for the "Sprint N failed" card title. */
  sprintN?: number;
  /**
   * The `deriveNextAction` verdict this halt was phrased from, when the producer
   * has one. Carried so the card's recommendation is DERIVED rather than
   * guessed: `deriveHaltRecommendation` (halt-recommendation.ts) reads `locus`
   * to decide which offered option actually performs the fix, and the card's
   * pre-selected index, its "recommended" marker and its reason line are all
   * fields of that one result. Producers that set it MUST pass the same advice
   * object `detail` was phrased from — a second `deriveNextAction` call with
   * different inputs would reintroduce exactly the divergence this prevents.
   */
  advice?: import("./next-action.js").NextActionAdvice;
  /** Actionable choices. UI renders these as buttons / list items. */
  recovery_options: readonly RecoveryOption[];
}

export interface RunPhasesOptions {
  flowDir: string;
  runId: string;
  manifest: ProductRunManifest;
  clarifiedSpec: import("../council/types.js").ClarifiedSpec;
  projectContext: ProjectContext;
  leader: import("./discovery-prompt-parser.js").LeaderLike;
  leaderModelId: string;
  awaitCustomerVerdict: (args: {
    flowDir: string;
    runId: string;
    phaseId: string;
    sprintN: number;
    reviewSummary: string;
  }) => Promise<Omit<CustomerDecision, "seq" | "timestampUtc" | "phaseId" | "sprintN">>;
  suppressPush?: boolean;
  backoffDelays?: number[];
  /** Project repo cwd — hosts `.planning/` when MUONROI_FLOW_NATIVE=1 */
  projectCwd?: string;
  idea?: string;
}

// ── P6: Backlog types ────────────────────────────────────────────────────────

export type BacklogItemStatus = "backlog" | "in_sprint" | "in_progress" | "done" | "blocked";
export type MvpPriority = "v1" | "v2" | "later";
export type EffortPoints = 1 | 3 | 5;

export interface BacklogItemEntity {
  name: string;
  /** CSV: "id:uuid, title:string" */
  fields: string;
  relationships?: string;
}

export interface BacklogItemEndpoint {
  method: string;
  path: string;
  request_body?: string;
  response_body?: string;
  auth_required: boolean;
}

export interface BacklogItem {
  id: string;
  title: string;
  description: string;
  acceptance_criteria: string[];
  entities: BacklogItemEntity[];
  endpoints: BacklogItemEndpoint[];
  mvp_priority: MvpPriority;
  deferral_reason?: string;
  status: BacklogItemStatus;
  assigned_sprint?: string;
  blockers?: string[];
  effortPoints: EffortPoints;
  createdAtUtc: string;
  updatedAtUtc: string;
}

export interface Backlog {
  runId: string;
  productSlug: string;
  items: BacklogItem[];
  /** SHA-256 (first 16 hex chars) of the ClarifiedSpec used to derive this backlog. */
  derivedFromClarifyId: string;
  createdAtUtc: string;
}

// ── P7: Sprint management types ─────────────────────────────────────────────

export type SprintStatus = "planned" | "active" | "done" | "abandoned";

/**
 * S1 — the done-gate verdict recorded once a sprint has finished executing.
 * `status: "done"` on `Sprint` means "ran to completion" (win or lose);
 * `verdict.pass` is the win/lose bit. Mirrors `flow/run-artifacts.ts`
 * `SprintOutcome`, which is the authoritative record `sprint-runner.ts`
 * already writes per sprint — this is the same shape, kept intentionally
 * parallel rather than re-derived, so the two never disagree.
 */
export interface SprintVerdictRecord {
  pass: boolean;
  score?: number;
  verify?: string;
  failedCondition?: string;
  reason?: string;
}

export interface Sprint {
  id: string; // "sprint-1", "sprint-2", ...
  number: number; // 1, 2, 3
  goal: string; // 1-line — what this sprint delivers
  itemIds: string[]; // BacklogItem.id refs
  status: SprintStatus;
  startedAtUtc?: string;
  endedAtUtc?: string;
  /** Present once the sprint has finished (see `SprintVerdictRecord`). */
  verdict?: SprintVerdictRecord;
}

export interface SprintPlan {
  runId: string;
  sprints: Sprint[];
  activeSprintId?: string;
  createdAtUtc: string;
}

export interface ProgressSnapshotItem {
  id: string;
  title: string;
  status: BacklogItemStatus;
  criteriaMet: number;
  criteriaTotal: number;
}

export interface ProgressSnapshotBlocker {
  itemId: string;
  title: string;
  reason: string;
}

export interface ProgressSnapshot {
  runId: string;
  productSlug: string;
  capturedAtUtc: string;
  // Clarify
  clarifyReady: boolean;
  clarifyGaps: string[];
  // Backlog
  backlogTotal: number;
  backlogV1Count: number;
  backlogDeferredCount: number;
  // Sprint
  sprintTotal: number;
  activeSprintNumber: number | null;
  activeSprintGoal: string | null;
  activeSprintPercentDone: number; // 0-100, rounded to 1 decimal
  activeSprintItems: ProgressSnapshotItem[];
  blockers: ProgressSnapshotBlocker[];
  // Worker liveness
  workerLastEventUtc: string | null;
  workerCurrentStage: string | null; // e.g. "Sprint 1 — Planning"
}

/**
 * Minimal shape of the implementation_plan artifact produced by council synthesis.
 * Mirrors the actual sections emitted by the Phase 1 debate under outputShape.kind === "implementation_plan".
 */
export interface ImplementationPlanArtifact {
  entities?: Array<{ name: string; fields?: string; relationships?: string }>;
  endpoints?: Array<{
    method: string;
    path: string;
    request_body?: string;
    response_body?: string;
    auth_required?: boolean;
  }>;
  acceptance_criteria?: string[];
  mvp_definition?: Array<{
    feature: string;
    included_in_v1: "yes" | "no";
    reason?: string;
  }>;
}
