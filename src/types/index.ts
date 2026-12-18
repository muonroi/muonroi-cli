import type { ModelMessage } from "ai";
import type { LspDiagnosticFile } from "../lsp/types";

export interface FileDiff {
  filePath: string;
  additions: number;
  removals: number;
  patch: string;
  isNew: boolean;
}

export interface PlanStep {
  title: string;
  description: string;
  filePaths?: string[];
}

export interface PlanQuestion {
  id: string;
  question: string;
  header?: string;
  type: "select" | "multiselect" | "text";
  options?: { id: string; label: string }[];
}

export interface Plan {
  title: string;
  summary: string;
  steps: PlanStep[];
  questions?: PlanQuestion[];
}

export type BuiltinSubagentId =
  | "general"
  | "explore"
  | "vision"
  | "verify"
  | "verify-detect"
  | "verify-manifest"
  | "computer";

export interface TaskRequest {
  /** Host-only durable evidence sink; never exposed in model tool schemas. */
  artifactJobPath?: string;
  /** A fresh, host-constrained independent verification of this exact saved result. */
  reviewOf?: { jobId: string; resultVersion: string };
  agent: BuiltinSubagentId | string;
  description: string;
  prompt: string;
  /** Explicit execution workspace; never infer a directory from prose. */
  cwd?: string;
  maxToolRounds?: number;
  /**
   * Explicit sub-agent model; skips the implicit tier walk (resolveModelForTask). An orchestrator's
   * choice must still cost less than the orchestrator itself (workerCostCeiling).
   */
  modelId?: string;
  /** Explicit worker effort; omitted uses the selected model's saved/catalog default. */
  reasoningEffort?: ReasoningEffort;
  /** Exact MCP capability grants for this worker; never grants orchestration tools. */
  allowedMcpTools?: string[];
  /** Workspace-relative file names, or recursive directories ending in '/'; [] is read-only. */
  writeScope?: string[];
  /**
   * Explicit choice of unscoped (shared, non-isolated) execution for an
   * edit-capable worker that must run shell commands. Required instead of
   * writeScope; omitting both is refused (workerWriteScopeRequiredError).
   */
  sharedExecution?: boolean;
  /** Return a durable background-worker receipt instead of waiting for completion. */
  background?: boolean;
}

export interface TaskRun {
  agent: string;
  description: string;
  summary: string;
  activity?: string;
}

export type DelegationStatus = "running" | "complete" | "error" | "cancelled";

/**
 * Known, actionable failure cause of a background delegation.
 * `rate-limited`: the provider account answered HTTP 429 even after the retry
 * budget — the account budget is shared by every agent, so the right response is
 * to wait / launch fewer, not to re-launch at once.
 */
export type DelegationFailureKind = "rate-limited" | "budget_exhausted";

/** Host observations, never a diagnosis of why a provider/harness failed. */
export interface DelegationFailureRecovery {
  /**
   * Typed observation of the terminal failure text (the host reads the marker so
   * the orchestrator does not interpret raw provider errors). `auth-failure`,
   * `rate-limit`, `context-overflow` and `provider-schema-refusal` are provider
   * answers; the rest are host/worker terminal markers.
   */
  symptom:
    | "missing-final-answer"
    | "output-limit"
    | "model-message-schema"
    | "provider-stall"
    | "auth-failure"
    | "rate-limit"
    | "context-overflow"
    | "provider-schema-refusal"
    | "unclassified";
  /** Provider of the worker model, when the job record names one (used to refuse fan-out after auth failure). */
  provider?: string;
  /** One-line host instruction for this symptom; absent when the symptom has none. */
  action?: string;
  rootCause: "not-established";
  capturedToolCalls: number;
  mutationToolCalls: number;
  commandToolCalls: number;
  artifactError?: string;
  /** Files named by captured edit/write calls (attempted, not proof of a landed change). */
  attemptedWritePaths?: string[];
  /** Last bounded mutation/command references; the full manifest remains authoritative. */
  inspect: Array<{ toolCallId: string; toolName: string; digest: string }>;
}

export interface DelegationRun {
  writeScope?: string[];
  writeScopeVersion?: number;
  id: string;
  agent: string;
  description: string;
  summary: string;
  status: DelegationStatus;
  resultVersion?: string;
  deliveryStatus?: "pending" | "delivered" | "acknowledged";
  /** Set on a failed delegation whose cause is known (see {@link DelegationFailureKind}). */
  failureKind?: DelegationFailureKind;
  failureRecovery?: DelegationFailureRecovery;
  /** Native tool captures; commands include observed invocations, even those returning an error. */
  effects?: { edits: number; commands: number };
  writtenPaths?: string[];
  /** Native writes refused after the file changed since the worker read it. */
  writeConflictPaths?: string[];
}

export interface SubagentStatus {
  agent: string;
  description: string;
  detail: string;
}

export interface BackgroundProcessInfo {
  id: number;
  pid: number;
  command: string;
}

export interface MediaAsset {
  kind: "image" | "video";
  path: string;
  url?: string;
  mediaType?: string;
  prompt?: string;
  sourcePath?: string;
  sourceUrl?: string;
  durationSeconds?: number;
  modelId?: string;
}

export interface ComputerToolMetadata {
  action: string;
  path?: string;
  hint?: string;
  ref?: string;
  app?: string;
  windowId?: string;
}

export interface VerifyRecipe {
  ecosystem: string;
  appKind: string;
  appLabel: string;
  shellInitCommands: string[];
  bootstrapCommands: string[];
  installCommands: string[];
  buildCommands: string[];
  testCommands: string[];
  startCommand?: string;
  startPort?: string;
  smokeKind: "http" | "cli" | "none";
  smokeTarget?: string;
  evidence: string[];
  notes: string[];
  /**
   * Test coverage as a 0..1 fraction.
   *
   * THREE-STATE, and the states are not interchangeable — see
   * `src/product-loop/coverage-signal.ts`, which is the only place this field's
   * meaning is defined:
   *  - a number  → MEASURED. `<= 0` is a truthful "nothing is covered" and
   *                blocks the engineering floor.
   *  - null/absent → NOT MEASURED. Blocks nothing; reading it as 0 is the bug
   *                that scored every .NET `/ideal` sprint 0 (run muauw6u93e1c).
   */
  coverage?: number | null;
  /**
   * Where `coverage` came from. `"measured"` = parsed from the project's own test
   * output by the deterministic verify floor; `"model-asserted"` = a number the
   * verify sub-agent wrote into its recipe JSON. A measurement overwrites an
   * assertion (see sprint-runner's floor merge). Absent on legacy records.
   */
  coverageSource?: "measured" | "model-asserted" | null;
  /**
   * Who named the commands in `testCommands`. `"model-asserted"` = the verify
   * sub-agent wrote them into its recipe JSON; `"disk-derived"` = they came from
   * the deterministic verify floor's own probe of the working tree
   * (`resolveFloorCommands`), which is unspoofable from inside the turn;
   * `"both"` = the array is the union of the two. The floor's set is UNIONED in,
   * never substituted, so a model cannot disarm the gate by emitting `[]` and a
   * model that knows a command the detector cannot see does not lose it — see
   * `src/product-loop/test-command-signal.ts`, the only place this field's
   * meaning is defined. Absent on legacy records and on recipes from paths that
   * do not stamp.
   */
  testCommandsSource?: "model-asserted" | "disk-derived" | "both" | null;
}

export interface VerifyEnvironmentManifest {
  ecosystem?: string;
  appKind?: string;
  appLabel?: string;
  shellInit?: string[] | string;
  shellInitCommands?: string[] | string;
  bootstrap?: string[] | string;
  bootstrapCommands?: string[] | string;
  install?: string[] | string;
  installCommands?: string[] | string;
  build?: string[] | string;
  buildCommands?: string[] | string;
  test?: string[] | string;
  testCommands?: string[] | string;
  start?: string;
  startCommand?: string;
  startPort?: string;
  smokeKind?: "http" | "cli" | "none";
  smokeTarget?: string;
  evidence?: string[] | string;
  notes?: string[] | string;
  sandbox?: {
    allowNet?: boolean;
    allowedHosts?: string[];
    ports?: string[];
    cpus?: number;
    memory?: number;
    diskSize?: number;
    secrets?: Array<{ name: string; fromEnv: string; hosts: string[] }>;
    from?: string;
    verifyBaseFrom?: string;
    guestWorkdir?: string;
    syncHostWorkspace?: boolean;
    shellInit?: string[];
    hostBrowserCommandsOnHost?: boolean;
  };
  recipe?: Partial<VerifyRecipe> & Record<string, unknown>;
}

export interface VerifyRetryStrategy {
  id: string;
  when: string;
  reason: string;
  commands: string[];
}

export interface VerifyArtifact {
  kind: "log" | "screenshot" | "video";
  path: string;
  description: string;
}

export interface ToolResult {
  /** Host collected; never parsed from model claims. */
  reviewEvidence?: ReviewToolEvidence[];
  /**
   * FC3 — tokens the sub-agent run billed (already recorded to the session as a `task`
   * usage event). Lets a council attribute isolated research / grounding-verify spend to
   * itself; never re-recorded, never shown to a model.
   */
  usage?: { modelId: string; inputTokens: number; outputTokens: number; cachedInputTokens: number };
  success: boolean;
  failureKind?: DelegationFailureKind;
  /** Validated file diff only; no mutation was applied. */
  preview?: boolean;
  output?: string;
  error?: string;
  diff?: FileDiff;
  plan?: Plan;
  task?: TaskRun;
  delegation?: DelegationRun;
  backgroundProcess?: BackgroundProcessInfo;
  media?: MediaAsset[];
  computer?: ComputerToolMetadata;
  verifyRecipe?: VerifyRecipe;
  lspDiagnostics?: LspDiagnosticFile[];
  /**
   * Opaque ID assigned by BashTool when a foreground command runs. The full
   * (untruncated, ANSI-stripped) stdout+stderr is cached in-memory keyed by
   * this ID so the agent can re-query it via `bash_output_get` instead of
   * re-running expensive commands with cosmetic flag changes (Fix #2).
   */
  bashRunId?: string;
  /** Total chars of cached stdout+stderr for this bashRunId, pre-truncation. */
  bashTotalChars?: number;
}

export interface ReviewToolEvidence {
  tool: "verification_run" | "read_file" | "grep" | "lsp_query" | "retrieve_tool_result";
  success: boolean;
  input: unknown;
  outputDigest: string;
  completedAt: string;
  cwd?: string;
  exitCode?: number | null;
  outputPreview?: string;
  scope?: "workspace" | "external" | "unknown" | "worker-artifact";
  artifact?: {
    jobId: string;
    resultVersion: string;
    toolCallId: string;
    digest: string;
    offset: number;
    chars: number;
    totalChars: number;
  };
  resolvedPaths?: string[];
}
export interface ReviewVerdict {
  verdict: "pass" | "fail";
  evidence: string[];
}
export interface DelegationAcceptanceInput {
  jobId: string;
  resultVersion: string;
  reviewJobId: string;
  reviewResultVersion: string;
}
export interface DelegationArtifactReadInput {
  /** Omitted = page through the saved result itself (offset/maxChars), not a tool artifact. */
  toolCallId?: string;
  resultVersion?: string;
  offset?: number;
  maxChars?: number;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolGroupItem {
  toolCall: ToolCall;
  result?: ToolResult;
  startedAt: number;
  finishedAt?: number;
  failed?: boolean;
}

export interface ToolGroup {
  id: string;
  state: "active" | "done" | "failed";
  items: ToolGroupItem[];
  startedAt: number;
  finishedAt?: number;
  /**
   * True when this group was rebuilt from a persisted transcript rather than
   * observed live (see ui/utils/group-tool-entries.ts). Its timestamps come
   * from entry write-time, so the elapsed span is NOT a real measurement and
   * must not be displayed as one.
   */
  restored?: boolean;
  inputTokens?: number;
  outputTokens?: number;
}

export interface ChatEntry {
  type: "user" | "assistant" | "tool_call" | "tool_result" | "structured_response" | "tool_group";
  content: string;
  /** Host-owned display metadata; raw content remains available to main/export. */
  internal?: boolean;
  /**
   * Host-local output (`/help`, `/skills`, `/ideal status`, …): rendered by the
   * TUI without a model call, so it is never saved to the session history and
   * never reaches the model. The end-of-turn transcript rebuild from saved
   * history (`mergeLocalEntries`) re-inserts these by timestamp instead of
   * dropping them.
   */
  local?: boolean;
  timestamp: Date;
  modeColor?: string;
  remoteKey?: string;
  sourceLabel?: string;
  queued?: boolean;
  toolCalls?: ToolCall[];
  toolCall?: ToolCall;
  toolResult?: ToolResult;
  toolGroup?: ToolGroup;
  structuredResponse?: StructuredResponse;
  reasoning?: string;
}

export interface StructuredResponse {
  taskType: string;
  data: Record<string, unknown>;
}

export type CouncilQuestionPhase =
  /**
   * Design S1 — the launch configurator, shown once the panel is resolved and
   * before the first token is spent. Reuses the askcard shell rather than
   * adding a card component, so the keyboard wiring is the one already proven.
   */
  | "council-setup"
  | "clarify"
  | "preflight"
  | "plan-confirm"
  | "post-debate"
  /**
   * D3/Task 8 — shown after "implement" is chosen on the post-debate card, once
   * the planner has drafted `.planning/PLAN.md` and the debate panel has
   * reviewed it (buildPostPlanCard). Distinct from "plan-confirm", which is the
   * older council_preflight review of the flat pre-debate ActionPlan.
   */
  | "post-plan"
  | "pil-interview"
  | "pil-acceptance"
  | "tool-loop-cap"
  | "safety-override"
  | "ask-user";

export type CouncilOptionKind = "choice" | "freetext" | "chat";

export interface CouncilQuestionOption {
  label: string;
  description?: string;
  value: string;
  kind: CouncilOptionKind;
  /** Model-driven: if true, picking this cancels the whole interaction (discovery) */
  isCancel?: boolean;
  /** Model-driven: if true, picking this triggers a re-interview round (discovery) */
  isAdjust?: boolean;
}

export interface CouncilQuestionData {
  questionId: string;
  question: string;
  context?: string;
  /** @deprecated use options[] */
  suggestions?: string[];
  isRequired: boolean;
  phase?: CouncilQuestionPhase;
  options?: CouncilQuestionOption[];
  defaultIndex?: number;
  /**
   * 1-based position of this question within the round's askable set, and how
   * many will be asked in total — rendered as a "2 / 3" counter beside the
   * phase chip. Clarify asks up to `getMaxInterviewQuestions()` questions and a
   * user answering the first one currently cannot tell whether they are one
   * question from the debate or four.
   *
   * `questionTotal` counts only questions that will actually be PUT to the
   * user: seed questions auto-filled from project discovery are skipped
   * silently, so counting them would promise interactions that never arrive.
   * Both absent → the counter is suppressed.
   */
  questionIndex?: number;
  questionTotal?: number;
}

/**
 * A previously-opened `council_question` that its waiter has GIVEN UP on —
 * the deadline elapsed, the run aborted, or an error tore the turn down
 * before an answer arrived. The UI must withdraw the matching card the
 * instant this arrives (never leave it on screen looking live when nothing
 * is listening any more) and show `notice` in its place.
 *
 * See `undebated-criteria-gate.ts`'s timeout branch for the canonical
 * producer and `use-app-logic.tsx`'s `council_question` chunk handlers for
 * the consumer.
 */
export interface CouncilQuestionWithdrawnData {
  /** The `CouncilQuestionData.questionId` this withdraws. */
  questionId: string;
  /** Stable machine code naming why the waiter stopped waiting. */
  reason: "timeout" | "aborted" | "run_ended" | "error";
  /** Human-readable text to show in place of the withdrawn card. */
  notice: string;
}

export type CouncilStatusPhase =
  | "clarify"
  | "panel_select"
  | "plan_debate"
  | "research"
  | "opening"
  | "exchange"
  | "evaluate"
  | "synthesis"
  | "summary";

export type CouncilStatusState = "start" | "tick" | "done" | "error";

export interface CouncilStatusData {
  statusId: string;
  state: CouncilStatusState;
  phase: CouncilStatusPhase;
  label: string;
  detail?: string;
  role?: string;
  elapsedMs?: number;
  /** Client-side first-seen stamp (upsertStatus), back-dated by the emitted elapsedMs. Drives live-ticking elapsed. */
  startedAt?: number;
  tokensIn?: number;
  tokensOut?: number;
  /**
   * Push-based stream liveness (additive, optional). `elapsedMs` alone cannot
   * prove a council call is alive: the tick generator only advances when the
   * CONSUMER pulls, so a round awaiting its pairs via Promise.all freezes it.
   * These two come from the token stream itself — `streamedChars` counts text +
   * reasoning deltas since the phase began, and `lastDeltaAgeMs` is the age of
   * the most recent delta. Growing chars / small age = SLOW BUT ALIVE; static
   * chars + growing age = genuinely STUCK.
   */
  streamedChars?: number;
  lastDeltaAgeMs?: number;
  errorMessage?: string;
}

/** High-level lifecycle event for a council phase. Drives the phase timeline UI. */
export type CouncilPhaseKind =
  | "clarification"
  | "clarification_round"
  | "preflight"
  | "debate_plan"
  | "research"
  | "opening"
  | "round"
  | "evaluation"
  | "mid_research"
  | "grounding_verify"
  | "summary"
  | "synthesis"
  | "action_plan"
  /**
   * Sprint stage emitted by sprint-runner — one of planning/implementation/
   * verification/judgment. label distinguishes the stage. Used so the user
   * can see what sprint-runner is doing instead of a silent "## Sprint N" header.
   */
  | "sprint_stage";

export type CouncilPhaseState = "active" | "done" | "error";

export interface CouncilPhaseEvent {
  /** Stable id for upserts; e.g. "phase:research", "phase:round-1". */
  phaseId: string;
  kind: CouncilPhaseKind;
  state: CouncilPhaseState;
  label: string;
  detail?: string;
  elapsedMs?: number;
  errorMessage?: string;
  /** Monotonic ordering hint; ties broken by insertion order. */
  sequence?: number;
  /**
   * Epoch-ms timestamp when the phase entered "active". When set on an
   * "active" event, the timeline UI computes a live-ticking elapsed display
   * (no need to keep sending elapsedMs updates from the emitter). Set
   * automatically by `phaseStart` in council/phase-events.ts.
   */
  startedAt?: number;
}

export interface CouncilPreflightData {
  preflightId: string;
  problemStatement: string;
  constraints: string[];
  successCriteria: string[];
  scope: string;
  participants: Array<{ role: string; model: string }>;
  researchNeeded: boolean;
  /** True when the working directory has no source code — research should prefer internet. */
  repoEmpty?: boolean;
  /** True when the user can override the research decision after approving the brief. */
  researchOverridable?: boolean;
}

export interface ExperienceWarningData {
  confidence: number;
  message: string;
  why: string;
  scopeLabel: string;
  principleUuid: string;
}

export interface ExperienceInjectedData {
  pointCount: number;
  pointIds: string[];
  /** Per-point detail so the TUI can show WHAT was injected, not just the count. */
  points?: Array<{ id: string; title: string; tier: "principle" | "behavioral" | "checkpoint" }>;
  scoreFloor: number;
  taskType?: string;
  domain?: string;
}

export type CouncilMessageKind = "debate" | "leader" | "synthesis" | "research";

export interface CouncilInfoCardSection {
  heading: string;
  body: string;
}

export interface CouncilInfoCard {
  title: string;
  sections: CouncilInfoCardSection[];
}

/**
 * Incremental council metadata for the context rail (P3). Emitted as one or more
 * `council_meta` chunks — the leader/panel/researchMode/costAware fields come
 * from the council entrypoint, the round budget/ceiling from inside runDebate
 * (locals invisible to the entrypoint). The UI upsert-merges each patch into a
 * single `councilMeta` object, so any subset of fields may be present.
 */
/**
 * One debate round's lifecycle record for the round-grouped transcript (P5/P6).
 * Emitted as `council_round` chunks: a `running` record at round start, then a
 * `done` record (guaranteed on every loop exit) carrying the outcome. The UI
 * upsert-merges by `round` (running → done overwrite).
 */
export interface CouncilRoundRecord {
  round: number;
  state: "running" | "done";
  /** This round's focus, carried from the prior round's `nextRoundFocus`. */
  topic?: string;
  /**
   * C2 — the C1-selected item id this round argued (`DebatableItem.id`),
   * when the debate was scoped to argue one item per round
   * (`CouncilConfig.perRoundFocus`). Absent on an unscoped, whole-plan round,
   * or on a round beyond the scoped item list (a leader-granted extension
   * past every item falls back to arguing the whole plan).
   */
  itemId?: string;
  /** Role labels of the participants active this round. */
  participants: string[];
  /** Number of debate pairs exchanged this round. */
  pairCount: number;
  /**
   * How many debate turns this round will produce if every pair completes —
   * emitted by the round loop, which is the only place that knows it (each pair
   * speaks twice, and disabled pairs are already filtered out). The UI needs a
   * denominator for "3 of 5 turns" and cannot derive one: `participants.length`
   * happens to match only for some panel sizes, and guessing it would put a
   * wrong progress bar in front of a user deciding whether to wait.
   */
  turnsExpected?: number;
  /** True when this round is beyond the leader's original planned budget. */
  emergent: boolean;
  /** Leader-evaluated criteria met / total (absent until the round is done). */
  criteriaMet?: number;
  criteriaTotal?: number;
  /** Leader's one-sentence decision reason. */
  leaderReason?: string;
  /** What the leader / engine decided at the end of this round. */
  leaderDecision?: "continue" | "stop" | "extend" | "aborted" | "circuit-break" | "eval-unavailable";
  /** Topic the leader set for the NEXT round (drives the overview). */
  nextRoundFocus?: string;
  /**
   * B5 — the leader's pre-round DIRECTIVE for this round (goal + criteria still
   * unmet going in). Captured on the round record so it survives into the
   * post-debate conclusion card, not only the ephemeral live directive bubble —
   * otherwise a user who looks away during the debate never sees the leader
   * conduct the round. Present only when the conductor is on + criteria pinned.
   */
  directive?: string;
  /**
   * This round's per-criterion stance snapshot — the data behind the round
   * receipt's "Locked this round" / "Still open" blocks. Same rows the rail and
   * Ctrl+T matrix render, frozen at the moment this round was graded so a later
   * round cannot rewrite what this one actually settled.
   */
  stanceRows?: CouncilStanceRow[];
  /**
   * The PREVIOUS round's aligned met-set, index-aligned to the pinned criteria.
   * Exists solely for the consensus delta (`0/4 → 2/4 · +2`): without it the
   * receipt can show the running total but not this round's contribution, and a
   * round that moved nothing looks identical to one that moved everything.
   * Absent on round 1 (nothing was met going in).
   */
  prevCriteriaMet?: boolean[];
  /**
   * C2b — indices into the pinned criteria list (`ClarifiedSpec.successCriteria`)
   * that this round's leader evaluation did NOT address. Their status/evidence
   * in this round's aggregate (`criteriaMet`, `stanceRows`) was carried forward
   * unchanged from the prior round rather than freshly judged — see
   * `alignCriteriaField` in `src/council/debate.ts`. Lets a reader tell "still
   * met" apart from "not looked at" instead of both looking identical. Absent
   * when no criterion needed carrying this round (every pinned criterion had a
   * match, or this is round 1 — no prior to carry from).
   */
  carriedCriteria?: number[];
}

/**
 * Incremental council metadata for the context rail (P3). Emitted as one or more
 * `council_meta` chunks — the leader/panel/researchMode/costAware fields come
 * from the council entrypoint, the round budget/ceiling from inside runDebate
 * (locals invisible to the entrypoint). The UI upsert-merges each patch into a
 * single `councilMeta` object, so any subset of fields may be present.
 */
/**
 * One panelist's position on a criterion, mirrored from the council layer's
 * `StanceMark` so UI components never import council internals.
 *
 *   "+" supports · "-" opposes · "~" conditional · null has not spoken
 */
export type CouncilStanceMark = "+" | "-" | "~" | null;

/**
 * One row of the stance matrix — a success criterion plus where each panelist
 * stands on it. Emitted per round on `council_meta` after the leader's
 * evaluation, so the rail and the Ctrl+T matrix answer "what is actually
 * blocking convergence" without an extra model call.
 *
 * Invariant: `stances` carries an entry for EVERY current panelist. A panelist
 * who has not argued the criterion maps to `null` — the renderer prints `·`.
 * A row the leader failed to grade arrives with every value `null` rather than
 * being dropped, so an un-gradeable criterion can never render as agreement.
 */
export interface CouncilStanceRow {
  criterion: string;
  met: boolean;
  /** Per-role stance, keyed by the participant role label. */
  stances: Record<string, CouncilStanceMark>;
  /** One-line reason the panel is split (contested rows only). */
  split?: string;
  /**
   * True when the leader marked this criterion settleable only by building —
   * not by further debate (mirrors `LeaderEvaluation.criteriaStatus[].deferred`
   * in `council/types.ts`). R4a: persisted here so downstream gates (e.g. the
   * undebated-criteria gate) CAN see it; carrying the flag through does not by
   * itself change what any gate decides — see `src/council/stance.ts`.
   */
  deferred?: boolean;
}

/**
 * Per-speaker run ledger entry backing the rail's panel block: how many turns a
 * panelist has taken and what those turns cost.
 *
 * `usd` is REAL spend accumulated from each debate call's usage callback priced
 * through the model catalog — not an estimate. It is 0 until that panelist's
 * first turn settles, and stays 0 for a model with no catalog pricing (rather
 * than inventing a number).
 */
export interface CouncilPanelLedgerEntry {
  role: string;
  /** Model that spoke for this role, when known. */
  model?: string;
  /** Completed turns this run. */
  turns: number;
  /** Accumulated real spend in USD. */
  usd: number;
}

export interface CouncilMetaPatch {
  /** The debate topic / question under discussion (shown at the top of the rail). */
  topic?: string;
  /** Leader model id driving the debate. */
  leader?: string;
  /** Panel member role labels. */
  panel?: string[];
  /** Planned round budget resolved for this debate. */
  roundBudget?: number;
  /** Hard ceiling rounds may extend to (emergent rounds). */
  roundCeiling?: number;
  /** Research mode enabled for this debate. */
  researchMode?: boolean;
  /** Cost-aware budgeting active. */
  costAware?: boolean;
  /**
   * The pinned outcome criteria the debate is graded against (the user-owned
   * `ClarifiedSpec.successCriteria`). Emitted once after clarify so the rail can
   * show the OUTCOME the debate is chasing — fixes "criteria met là gì tôi không
   * biết". Stable for the whole debate.
   */
  successCriteria?: string[];
  /**
   * Per-criterion met status, index-aligned to `successCriteria`. Upsert-merged
   * and refreshed after each round's leader evaluation so the rail shows live
   * ✓/○ against the pinned criteria. Length matches `successCriteria`.
   */
  criteriaMet?: boolean[];
  /**
   * Per-criterion stance rows from the latest leader evaluation — the data
   * behind the rail's inline "who is on which side" sigils and the Ctrl+T
   * stance matrix. Index-aligned to `successCriteria`. Replaced wholesale each
   * round (not merged per-row), so a criterion the panel flipped on shows the
   * CURRENT split rather than a union of every round's positions.
   */
  stanceRows?: CouncilStanceRow[];
  /**
   * Per-speaker turns + real spend. Replaced wholesale on each patch — the
   * emitter owns the running totals, so the UI never has to accumulate.
   */
  panelLedger?: CouncilPanelLedgerEntry[];
}

export interface CouncilMessage {
  kind: CouncilMessageKind;
  speaker: { role: string; model: string };
  partner?: { role: string }; // debate turns only
  round?: number; // debate / leader only
  // Leader-only (B5 conductor). "directive" = pre-round steering the leader
  // issues BEFORE the exchanges (round goal + which criteria are still unmet);
  // "verdict" = post-round grading AFTER the eval. Absent → a plain leader eval.
  phase?: "directive" | "verdict";
  text: string; // raw markdown body
  toolCalls?: { name: string }[];
  attempts?: number; // >1 → "recovered on retry" badge
  failureReason?: string; // present → render inline skipped line, not a bubble
  runId?: string; // reserved for future multi-session demux
  /**
   * Wall-clock of THIS speaker's LLM call, including retries.
   *
   * Without it the only timed council rows are `debate_complete` (the whole
   * debate, measured at 87s..1128s) and `council_summary` — aggregates that
   * cannot say WHICH model burned the time, so every latency diagnosis is
   * guesswork. Persisted to `interaction_logs.duration_ms` alongside the
   * `speakerModel` this row already carries, making the bottleneck queryable.
   */
  durationMs?: number;
}

export interface StreamChunk {
  type:
    | "content"
    | "tool_calls"
    | "tool_result"
    | "council_question"
    /**
     * The counterpart to `council_question`: the waiter that opened it gave up
     * before an answer arrived. Carries `councilQuestionWithdrawn`. The UI must
     * clear the matching pending card (if still showing) and render `notice` in
     * its place — never leave a card on screen once nothing is listening.
     */
    | "council_question_withdrawn"
    | "council_preflight"
    | "council_status"
    | "council_phase"
    | "council_message"
    | "council_info_card"
    | "council_meta"
    | "council_round"
    /**
     * The debate is over and the SAME turn continues into other work.
     *
     * The live council arrays (messages / info cards / rounds / phases) render
     * as an append-only block BELOW the timestamp-sorted transcript, and are
     * torn down only at a turn boundary. A post-debate continuation runs INSIDE
     * the turn, so without this signal every message it produces is appended
     * above a still-mounted council block and reads as swallowed — the user sees
     * nothing until the turn finally ends (user report 2026-07-27).
     */
    | "council_collapse"
    | "done"
    | "error"
    | "reasoning"
    | "structured_response"
    | "product_status_card"
    | "experience_warning"
    | "experience_injected"
    | "push_notification"
    | "halt"
    | "toast"
    | "task_list_update";
  content?: string;
  toolCalls?: ToolCall[];
  toolCall?: ToolCall;
  toolResult?: ToolResult;
  isAuthError?: boolean;
  /**
   * The error chunk is a turn-watchdog kill (the turn produced no output for the
   * idle window, e.g. a provider stream that stalled) — transient, unlike a
   * provider/tool error. The /ideal autopilot retries such a turn a bounded
   * number of times instead of ending the whole run (session 876b87182b86).
   */
  isWatchdogStall?: boolean;
  structuredResponse?: StructuredResponse;
  councilQuestion?: CouncilQuestionData;
  /** Populated when type === "council_question_withdrawn". */
  councilQuestionWithdrawn?: CouncilQuestionWithdrawnData;
  councilPreflight?: CouncilPreflightData;
  councilStatus?: CouncilStatusData;
  councilPhase?: CouncilPhaseEvent;
  councilMessage?: CouncilMessage;
  councilInfoCard?: CouncilInfoCard;
  councilMeta?: CouncilMetaPatch;
  councilRound?: CouncilRoundRecord;
  productStatusCard?: import("../product-loop/types.js").ProductStatusCardData;
  /** Populated when type === "halt". Contains structured recovery options. */
  haltChunk?: import("../product-loop/types.js").HaltChunk;
  experienceWarning?: ExperienceWarningData;
  experienceInjected?: ExperienceInjectedData;
  taskListSnapshot?: TaskListSnapshot;
  /**
   * Populated when type === "toast". A transient, ephemeral notice (e.g.
   * "initializing sub-session…") that the UI shows briefly then auto-dismisses
   * — it is NOT appended to the persisted assistant message. `content` holds
   * the text; `toastLevel` selects the style (defaults to "info").
   */
  toastLevel?: "info" | "warn" | "error";
}

export type TaskListItemStatus = "pending" | "in_progress" | "completed";

export interface TaskListItem {
  id: string;
  subject: string;
  /** Present-continuous form shown while in_progress (e.g. "Reading files"). Falls back to subject. */
  activeForm?: string;
  status: TaskListItemStatus;
}

// Full snapshot of the agent's current task list. Each todo_write tool call
// replaces the previous snapshot entirely — the UI panel re-renders from this.
export interface TaskListSnapshot {
  items: TaskListItem[];
  /** Derived counts, included so the UI footer doesn't need to recompute. */
  counts: {
    completed: number;
    inProgress: number;
    pending: number;
    total: number;
  };
  /** Server timestamp (ms since epoch) of the snapshot. */
  ts: number;
}

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export type ModelTier = "fast" | "balanced" | "premium";

/**
 * Provider account limits for a model, as DECLARED by `the model catalog API`'s
 * `rate_limits` block. Runtime-facing (camelCase) mirror of `CatalogRateLimits`.
 *
 * `undefined` on any field means the catalog publishes no value for it — see
 * `UNDECLARED_RATE_LIMITS` in src/providers/rate-limiter.ts for the policy that
 * applies then. Never treat a missing field as zero.
 */
export interface ModelRateLimits {
  /** Maximum simultaneous in-flight requests. */
  concurrency?: number;
  /** Maximum requests started per minute. */
  requestsPerMinute?: number;
  /**
   * Maximum tokens per minute. Enforced machine-wide by src/providers/rate-ledger.ts
   * (estimate reserved before the call, corrected with reported usage after);
   * the per-process pacer in rate-limiter.ts does not count tokens.
   */
  tokensPerMinute?: number;
}

export interface ModelInfo {
  id: string;
  name: string;
  contextWindow: number;
  inputPrice: number;
  outputPrice: number;
  cachedInputPrice?: number;
  cacheWritePrice?: number;
  /** Per-request prompt threshold; input multiplier also covers cache reads/writes. */
  longContextPricing?: { inputTokenThreshold: number; inputMultiplier: number; outputMultiplier: number };
  reasoning: boolean;
  description: string;
  tier?: ModelTier;
  provider?: string;
  aliases?: string[];
  responsesOnly?: boolean;
  multiAgent?: boolean;
  supportsClientTools?: boolean;
  supportsMaxOutputTokens?: boolean;
  /**
   * The model's declared maximum output tokens, from `the model catalog API`'s
   * `max_output_tokens`. This budget is SHARED with the model's thinking block
   * on every reasoning model measured so far (StepFun, OpenAI Responses,
   * Anthropic, DeepSeek all bill reasoning inside the output cap), which is why
   * `resolveMaxOutputTokens` in src/providers/capabilities.ts sizes a reasoning
   * request from this field instead of the caller's visible-output number.
   *
   * `undefined` when the catalog declares `0` — that is the "not published /
   * not applicable" SENTINEL, not a ceiling of zero (see `step-3.7-flash`,
   * whose own catalog description reads "The documented maximum output-token
   * limit is not published", and the six StepFun audio/image models). Callers
   * must treat undefined as "unknown ceiling" and fall back to a declared
   * default; never as 0.
   */
  maxOutputTokens?: number;
  /**
   * When set, the provider rejects any temperature other than this exact value
   * (e.g. Moonshot/Kimi: "only 1 is allowed for this model"). Callers must send
   * this value verbatim rather than their preferred temperature — see
   * `resolveTemperature` in src/providers/capabilities.ts.
   */
  fixedTemperature?: number;
  defaultReasoningEffort?: ReasoningEffort;
  supportsReasoningEffort?: boolean;
  /** Forced thinking cannot be disabled, including on format-only calls and retries. */
  thinkingType?: "enabled" | "adaptive" | "forced";
  supportsVision?: boolean;
  /** When false, excluded from getModelByTier / automatic compaction routing. Default: routable. */
  tierRouting?: boolean;
  /** Set when the row was built from a user-declared custom provider (never auto-selected, no price). */
  custom?: boolean;
  /** Extra tiers this model may satisfy in getModelByTier (primary tier remains `tier`). */
  routingTiers?: ModelTier[];
  roles?: string[];
  /**
   * What the model physically accepts and returns. Distinct from `roles`, which
   * says which JOBS a model may be assigned — a routing concept, not a modality
   * one. Absent means text-in/text-out (see `canServeTextRequests`).
   */
  modalities?: ModelModalities;
  /** Part E — model has native online web research (its own web_search/browsing). */
  nativeWebResearch?: boolean;
  /**
   * Provider account limits declared by `the model catalog API`'s `rate_limits`, mapped
   * through `catalogModelToModelInfo`. Consumed by the request pacer in
   * src/providers/rate-limiter.ts via the metered gate.
   *
   * `undefined` means the catalog declares nothing for this model — that model
   * is dispatched unpaced (see `UNDECLARED_RATE_LIMITS`). Before this field
   * existed the catalog's `rate_limits` block was validated, unit-tested, and
   * then silently discarded here, so nine models published a 10 RPM ceiling that
   * no production code could read.
   */
  rateLimits?: ModelRateLimits;
  /**
   * P0-5b — model emits its NATIVE tool-call markup as plain-text content when a
   * request carries no tool schemas. Arms the provider-boundary output guard
   * (`src/providers/tool-markup-guard.ts`) via
   * `ProviderCapabilities.emitsNativeToolCallMarkup`. Absent → the provider's
   * capability class decides (StepFun defaults on; everyone else off).
   */
  emitsNativeToolCallMarkup?: boolean;
}

/** A modality a model can accept as input or produce as output. */
export type Modality = "text" | "image" | "audio";

/**
 * Declared input/output modalities for a catalog model.
 *
 * An input/output PAIR rather than a single label, because the catalog contains
 * models that convert between modalities: a text-to-speech row is text-in but
 * audio-out, and a speech-recognition row is audio-in but text-out. A single
 * label cannot express either, yet both must be kept out of a text seat — for
 * opposite reasons (one cannot return the answer, the other cannot read the
 * question). The pair also covers the nine text+image models without needing a
 * second concept alongside `supports_vision`.
 */
export interface ModelModalities {
  input: Modality[];
  output: Modality[];
}

export type AgentMode = "agent" | "plan" | "ask";
export type SessionStatus = "active" | "completed" | "archived" | "abandoned";
export type SessionKind = "conversation" | "rotation" | "subagent";
export type UsageSource = "message" | "title" | "task" | "delegation" | "council" | "compaction" | "vision" | "other";

export interface WorkspaceInfo {
  id: string;
  scopeKey: string;
  canonicalPath: string;
  gitRoot: string | null;
  displayName: string;
  lastSeenAt: Date;
}

export interface SessionInfo {
  id: string;
  workspaceId: string;
  title: string | null;
  model: string;
  mode: AgentMode;
  cwdAtStart: string;
  cwdLast: string;
  status: SessionStatus;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One row in the `/sessions` resume picker: a whole conversation tree collapsed
 * to a single entry. `id`/`title`/`createdAt` describe the tree root; `resumeId`
 * is the latest leaf to relaunch; `model`/`updatedAt`/`status` describe that leaf.
 */
export interface ResumeEntry extends SessionInfo {
  resumeId: string;
}

export interface UsageEvent {
  id: number;
  sessionId: string;
  messageSeq: number | null;
  source: UsageSource;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costMicros: number;
  createdAt: Date;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface SessionSnapshot {
  workspace: WorkspaceInfo;
  session: SessionInfo;
  messages: ModelMessage[];
  entries: ChatEntry[];
  totalTokens: number;
}

export const MODES: { id: AgentMode; label: string; color: string }[] = [
  { id: "agent", label: "Agent", color: "#5c9cf5" },
  { id: "plan", label: "Plan", color: "#e5c07b" },
  { id: "ask", label: "Ask", color: "#22c55e" },
];
