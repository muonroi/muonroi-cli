import type { ModelMessage } from "ai";
import type { ZodType } from "zod";
import type { ProcessMessageObserver } from "../orchestrator/agent-options.js";
import type { CouncilPanelLedgerEntry, CouncilStanceRow, TaskRequest, ToolResult } from "../types/index.js";
import type { ModelRole } from "../utils/settings.js";

/**
 * Bridge to the orchestrator's isolated sub-agent runner (runTaskRequest). When
 * wired into a council run, heavy phases (research; #3 grounding-verify) execute
 * in a budget-capped, near-empty explore sub-agent instead of an in-process
 * multi-step generateText that bloats the council thread/context. The bridge
 * closure captures the council abort signal, so callers pass only the request.
 */
export type IsolatedTaskRunner = (request: TaskRequest) => Promise<ToolResult>;

/**
 * Sentinel a UI sends back through `respondToQuestion` when the user DISMISSED a
 * council askcard (Esc) rather than submitting it.
 *
 * The distinction is load-bearing on the post-debate card: an empty SUBMIT means
 * "take the recommended option" (the card pre-selects one and labels it
 * Recommended), while a dismiss means "do nothing". Both used to arrive as `""`,
 * so honouring the default for an empty submit would silently have turned Esc
 * into "run the recommended action" — a worse bug than the one being fixed.
 *
 * Mirrors ASK_USER_DISMISSED for the ask_user tool. Consumers that do not send
 * it are unaffected: an unknown value still routes as a free-text follow-up and
 * `""` still resolves to the default.
 */
export const COUNCIL_ANSWER_DISMISSED = "(the user dismissed the council card without answering)";

// ── Clarification Phase ─────────────────────────────────────────────────────

export interface CouncilQuestion {
  questionId: string;
  question: string;
  context?: string;
  suggestions?: string[];
  isRequired: boolean;
}

export interface ClarifiedSpec {
  problemStatement: string;
  constraints: string[];
  successCriteria: string[];
  scope: string;
  rawQA: Array<{ question: string; answer: string }>;
  /** Maps dimension IDs to their resolution status. Used by Product Loop. */
  resolved?: Record<string, "answered" | "unspecified" | "skipped">;
  // ── P5: Ready-gate additions (all optional — backward compat) ────────────
  /** Self-judged confidence score (0–1) that the spec is ready for debate. */
  confidenceScore?: number;
  /** Outstanding gaps the agent identified; empty when ready === true. */
  remainingGaps?: string[];
  /**
   * True when the ready-gate judge decided the spec is sufficient.
   * Invariant: ready === (remainingGaps?.length ?? 1) === 0
   */
  ready?: boolean;
  /** Full Q&A history including gap-driven follow-up rounds. */
  clarifyHistory?: Array<{
    question: string;
    answer: string;
    /** ISO timestamp of when the answer was recorded. */
    ts: string;
  }>;
  /** Populated by P6 when the spec is converted to a Backlog. */
  backlogId?: string;
  /**
   * Ongoing-task / conversation context captured at council entry. Attached in
   * council/index.ts on BOTH the explicit `/council` path and auto-council, so
   * every debate stage (not just the opening statement) stays anchored to the
   * parent task and the decisions already made earlier in the session. Optional
   * for backward compat — empty when the council runs with no prior context.
   */
  parentContext?: string;
  /**
   * Locked at the launch card (design 2026-08-04). Authoritative for the whole
   * run — but be precise about WHAT it actually drives, because the design doc's
   * D1 over-claims and this comment used to repeat it: the card fires AFTER
   * `debatePlan` (and therefore outputShape and panel composition) is already
   * computed, so the lock cannot influence either. Its one real consumer is the
   * POST-DEBATE transition: `resolveRunKind` (which feeds
   * `pickPostDebateRecommendation`) and, through it, whether the planner /
   * plan-review / post-plan-card path runs at all.
   *
   * When absent (non-interactive paths, resumed pre-2026-08 specs) callers fall
   * back to synthesisOutputKind.
   */
  intentKind?: IntentKind;
}

// ── Preflight ────────────────────────────────────────────────────────────────

export interface CouncilPreflight {
  preflightId: string;
  problemStatement: string;
  constraints: string[];
  successCriteria: string[];
  scope: string;
  participants: Array<{ role: string; model: string }>;
  researchNeeded: boolean;
}

// ── Debate Phase ─────────────────────────────────────────────────────────────

/**
 * One panelist's position on a single success criterion, as graded by the leader
 * during its per-round evaluation.
 *
 *   "+"  supports      "-"  opposes      "~"  conditional      null  has not spoken
 *
 * `null` is load-bearing: a panelist who never argued a criterion must NEVER be
 * folded into the agreeing majority, or a 4/5 with one abstention reads as
 * opposition (and a 3/5 with two abstentions reads as consensus).
 */
export type StanceMark = "+" | "-" | "~" | null;

export interface LeaderEvaluation {
  allCriteriaMet: boolean;
  criteriaStatus: Array<{
    criterion: string;
    met: boolean;
    evidence: string;
    /**
     * Per-panelist stance keyed by role label. Absent when the leader's model
     * omitted the field or emitted an unparseable shape — callers must treat
     * absence as "unknown", never as agreement.
     */
    stances?: Record<string, StanceMark>;
    /** One-line reason the panel is split, present only on a contested criterion. */
    split?: string;
    /**
     * True when this criterion cannot be satisfied by DEBATING at all — it is
     * only closable by work that happens after the debate (landing the code,
     * running the tests, observing the changed behaviour). Set by the leader.
     *
     * Load-bearing: such a criterion must never drive "extend N more rounds".
     * Session 811336618ee0 pinned "thực hiện được thay đổi cụ thể trong code"
     * and "sau thay đổi … vẫn giữ hành vi" — 2 of 4 criteria a debate structurally
     * cannot meet. The escalation card offered "Extend 2 more rounds", the user
     * took it, two extra rounds ran (~6 min, ~$0.05) and the count stayed 2/4,
     * because more debate can never close a criterion that requires a mutation.
     */
    deferred?: boolean;
  }>;
  unresolvedPoints: string[];
  needsResearch: boolean;
  researchQuery?: string;
  shouldContinue: boolean;
  reason: string;
  /** Citations / total verifiable claims ratio (0.0–1.0). Computed by evaluateDebate after each round. */
  evidenceDensity?: number;
  /** Count of [REFUTED] tags + explicit concessions found in the exchange text. */
  disagreementResolved?: number;
  /**
   * Leader-requested round extension. When set and `shouldContinue=true`, the
   * debate loop bumps its max-rounds budget by this amount, capped at the
   * absolute hard ceiling. Use sparingly — only when the debate is genuinely
   * close to resolving the last unresolved point.
   */
  extendRounds?: number;
  /**
   * One-line focus/topic the leader sets for the NEXT round when the debate
   * continues. Surfaced in the round-grouped transcript overview (P6). Optional
   * — absent on convergence/stop.
   */
  nextRoundFocus?: string;
}

/**
 * T-obs — what the grounding-verify pass checked, persisted on the council trace
 * (CouncilMemoryRecord, saved as `councilTrace`) and the `council_summary` row,
 * so a run's citation check can be audited after it ends.
 */
export interface CouncilGroundingVerifyTrace {
  /** Round whose evaluation it ran before, or "post" when it ran after the round loop. */
  ranAtRound: number | "post";
  /** Model the verifier ran on. */
  modelId: string;
  /**
   * How the verifier ended: "ok" = it returned output (counted below);
   * "empty" = it succeeded with no output; "failed" = it reported failure or
   * threw. The counts are 0 unless "ok".
   */
  outcome: "ok" | "empty" | "failed";
  /** ROWS whose file citations all resolved (fed to evaluation + synthesis). */
  verified: number;
  /** ROWS dropped because at least one of their file citations did not resolve. */
  droppedCount: number;
  /** URL-only ROWS (fed as unchecked web evidence, never counted). */
  webCount: number;
  /**
   * Drop reason (numbers and paths normalized) → number of dropped CITATIONS
   * with that reason. A dropped row can have several bad citations, so these
   * counts can sum to more than `droppedCount`.
   */
  dropReasons: Record<string, number>;
  /** Up to 5 dropped citations ("<citation> — <reason>"), each at most 200 chars. */
  examples: string[];
}

export interface DebateState {
  spec: ClarifiedSpec;
  exchangeLogs: Map<string, string[]>;
  runningSummary: string;
  roundCount: number;
  researchFindings?: string;
  active: CouncilParticipant[]; // mutated positions from debate rounds — NEW (Phase 14 CQ-02)
  /** Evidence density from the final leader evaluation (0.0–1.0). Drives confidence badge. */
  finalEvidenceDensity?: number;
  /**
   * Total claims participants explicitly tagged ([CONFIRMED]/[REFUTED]/
   * [UNVERIFIED]) across the debate. 0 = no evidence tags emitted, so density
   * is unmeasurable rather than genuinely 0% — the badge distinguishes them.
   */
  finalTaggedClaims?: number;
  /**
   * S1c — the grounding-verify pass's CONFIRMED/REFUTED rows whose citations
   * resolved against the repo (citation-validate.ts), one per line. Fed to the
   * final round evaluation and to synthesis as a separate "Verified evidence"
   * section; never merged into `exchangeLogs`. Undefined when the pass did not
   * run or verified nothing.
   */
  verifiedEvidence?: string;
  /**
   * T-obs — the grounding-verify citation check, for audit after the run.
   * Undefined when the pass did not run.
   */
  groundingVerify?: CouncilGroundingVerifyTrace;
  /** FC3 — optional work the council cost budget skipped; undefined when none was. */
  budgetStop?: CouncilBudgetStop;
  /** Role-indexed per-round positions for follow-up citations. */
  archive?: DebateArchiveEntry[];
  /**
   * Per-participant opening failures (model + last error) for every speaker that
   * never produced a position. Populated even when SOME openings succeed, so the
   * caller can report a partial panel; when it accounts for the whole panel the
   * run is aborted rather than synthesized (see council/index.ts). Exists because
   * the provider error string was previously unreachable outside an opt-in debug
   * log — see session e74e820c6417.
   */
  openingFailures?: Array<{ model: string; role: string; error: string }>;
  /**
   * F1 — the last successful round's per-criterion met flags, index-aligned to
   * `spec.successCriteria`. Lets the post-debate card tell whether the debate
   * actually satisfied the pinned success criteria (distinct from evidence
   * density) so an unmet outcome is framed as provisional, not a settled
   * decision. Undefined when the spec had no pinned criteria or no round eval
   * ever produced a criteria status (treated as all-unmet by the card).
   */
  finalCriteriaMet?: boolean[];
  /**
   * Index-aligned to `spec.successCriteria`: true when the leader judged that
   * criterion closable only AFTER the debate (it needs the code landed / tests
   * run), so no number of rounds can move it. The post-debate card reports these
   * as "deferred to implementation" instead of counting them as failures, and
   * the escalation boundary never offers to extend for them.
   */
  finalCriteriaDeferred?: boolean[];
  /**
   * B4 interactive escalation outcome. Set when the debate hit a stop-with-unmet
   * boundary and the outcome was resolved, either by the user (`respondToQuestion`
   * prompted, and they chose an action: `extend` granted extra rounds past the
   * ceiling, `accept` proceeded with criteria open, `rescope` asked to narrow the
   * scope) or automatically (`RunCouncilOptions.autoAcceptEscalation` — no human
   * is present, see `auto` below). Undefined when the boundary was never reached
   * (all criteria met, or no criteria pinned). Lets synthesis/caller react to a
   * partial stop.
   */
  escalation?: {
    action: "extend" | "accept" | "rescope";
    grantedRounds?: number;
    /**
     * D6 — true when this resolution was the automatic
     * `autoAcceptEscalation` path (no `respondToQuestion` card was shown),
     * false/undefined when a human actually answered the card. Lets a
     * persisted record (`sprints/<n>-item-debate.json`) say honestly that
     * the stop was auto-accepted rather than leaving the reader to guess.
     */
    auto?: boolean;
  };
  /**
   * S8 — the run receipt inputs the post-debate card reports back ("2 rounds ·
   * 14 turns · 3/4 criteria met · $0.19 · 4m12s"). Measured by the debate loop;
   * the caller has no other way to see per-speaker spend or wall clock, and the
   * numbers users ask for first should not have to be reconstructed.
   */
  panelLedger?: CouncilPanelLedgerEntry[];
  /** Wall-clock duration of the debate loop, ms. */
  elapsedMs?: number;
  /**
   * The final per-criterion stance snapshot, so the post-debate card can offer
   * "re-run with <role>'s objection as the topic" against a position that was
   * actually recorded rather than an invented one.
   */
  finalStanceRows?: CouncilStanceRow[];
}

/**
 * Single position taken by a participant in one round. Used to answer
 * "who said what" follow-ups after the debate ends.
 *
 * NOTE: stores an `excerpt` (head-truncated) instead of the full position
 * text. The full content lives in `[Debate Transcript]`; the archive is a
 * citation index only. Persisting full text here used to grow the
 * `[Council Memory]` record to 70KB+ per session.
 */
export interface DebateArchiveEntry {
  round: number;
  role: ModelRole;
  model: string;
  stanceName?: string;
  /** Head excerpt (~400 chars) for citation in follow-ups. */
  excerpt: string;
  /** Original full length so the digest can hint at how much was trimmed. */
  length: number;
  toolsUsed?: string[];
}

/**
 * A debate stance is the lens a participant adopts for a SPECIFIC topic.
 * Decoupled from {@link ModelRole} (which only picks a model slot from config).
 * Leader LLM proposes stances per topic at planning time.
 */
export interface DebateStance {
  /** Short label, e.g. "Comparative Analyst", "Cost Skeptic". */
  name: string;
  /** One-sentence lens, e.g. "How does the subject compare to alternatives?" */
  lens: string;
  /** Optional concrete focus, e.g. "Cite numbers with sources only". */
  focus?: string;
}

export interface CouncilParticipant {
  role: ModelRole;
  model: string;
  position: string;
  /** Set after debate planning — leader-proposed stance for this topic. */
  stance?: DebateStance;
}

// ── Planning Phase ───────────────────────────────────────────────────────────

export interface ActionPlan {
  steps: Array<{
    description: string;
    agent?: string;
    priority: "high" | "medium" | "low";
  }>;
  estimatedComplexity: "trivial" | "moderate" | "complex";
  prerequisites: string[];
  // NOTE: no `phases` field. It was added by the 2026-08-04 branch and was never
  // written and never read — the phased plan lives on DISK as `.planning/PLAN.md`
  // and is parsed by `plan-artifact.ts`; the executor reads that file, not this
  // object. Removed rather than left as a dead field by the same branch that
  // deleted `generate_plan` for being dead.
}

// ── Council Outcome (extends existing for backward compat) ───────────────────

/**
 * Bounded output-intent kind. The leader LLM selects FROM this vocabulary; an
 * out-of-set value is coerced to "evaluation" at the planner/consumer boundary
 * (see coerceIntentKind). This makes "drifted intent" unrepresentable at the
 * type level — three prior bugs (bab91d29, 5c18d1d5, 12d3022b) all branched on
 * a free-form string the model emitted and the code trusted.
 *
 * Two clusters:
 *   - ANALYSIS kinds — the synthesis IS the deliverable; never a build mandate:
 *     decision | evaluation | investigation | resolve_question
 *   - IMPLEMENTATION kinds — carry an "original task" forward through the build
 *     workflow: implementation_plan | action_items
 */
export type IntentKind =
  | "decision"
  | "evaluation"
  | "investigation"
  | "resolve_question"
  | "implementation_plan"
  | "action_items";

/** Analysis-shape kinds. Synthesis is self-contained — no build carry-forward. */
export const ANALYSIS_INTENT_KINDS = new Set<IntentKind>([
  "decision",
  "evaluation",
  "investigation",
  "resolve_question",
]);

/** Implementation-shape kinds. The post-debate flow may carry the conclusion forward. */
export const IMPLEMENTATION_INTENT_KINDS = new Set<IntentKind>(["implementation_plan", "action_items"]);

/**
 * Coerce any LLM-emitted value into a valid IntentKind. Unknown / empty / non-string
 * → "evaluation" (the safe analysis default — never a build mandate). Call this at
 * every boundary where untrusted model output becomes an IntentKind.
 */
export function coerceIntentKind(raw: unknown): IntentKind {
  if (typeof raw !== "string") return "evaluation";
  const trimmed = raw.trim();
  return ANALYSIS_INTENT_KINDS.has(trimmed as IntentKind) || IMPLEMENTATION_INTENT_KINDS.has(trimmed as IntentKind)
    ? (trimmed as IntentKind)
    : "evaluation";
}

/** True for implementation-shape kinds (the post-debate flow may carry forward). */
export function isImplementationKind(kind: IntentKind): boolean {
  return IMPLEMENTATION_INTENT_KINDS.has(kind);
}

/**
 * Amendment A1 (2026-08-07, session 947db934b573) — may `action` be the
 * post-debate DEFAULT selection under the locked `kind`?
 *
 * This is a DEFAULT-eligibility check only — never a filter. The ruling is
 * "not default", not "not offered": an action this returns false for must
 * stay visible in the option list (the model-first option policy exists so a
 * debate can surface build work the user did not know to ask for — see
 * session 8191ecaee149 — and suppressing the option would re-break that).
 *
 * Derived from the existing ANALYSIS/IMPLEMENTATION_INTENT_KINDS split via
 * isImplementationKind — no new hardcoded kind list. "implement" is the only
 * build action in PostDebateActionId, so it is the only action gated: for an
 * analysis-shape kind (the synthesis IS the deliverable, never a build
 * mandate) it is not default-eligible; for an implementation-shape kind, or
 * for every other action id (including the context-only "refine" /
 * "retry_synthesis" values index.ts adds), it is.
 */
export function isDefaultEligiblePostDebateAction(kind: IntentKind, action: string): boolean {
  if (action !== "implement") return true;
  return isImplementationKind(kind);
}

/**
 * Output shape proposed by the leader LLM per topic.
 * Drives both the synthesis JSON schema and the human-readable Markdown sections.
 */
export interface OutputSection {
  /** JSON key in the final outcome, e.g. "strengths", "actionItems". */
  key: string;
  /** Markdown heading rendered to the user, e.g. "Strengths". */
  heading: string;
  /** Hint to the synthesizer LLM about what belongs in this section. */
  prompt: string;
  /** "list" → array of strings; "text" → free-form string; "objectList" → array of objects. */
  shape: "list" | "text" | "objectList";
}

export interface OutputShape {
  /** Authoritative intent kind — bounded by {@link IntentKind}. LLM output is coerced. */
  kind: IntentKind;
  sections: OutputSection[];
  /** Behavioural rules the synthesizer must obey. */
  guardrails: string[];
}

export interface DebatePlan {
  /** Leader's one-sentence read of what the user actually asked for. */
  intentSummary: string;
  /** Leader-proposed stances. Length usually 2-4. */
  stances: DebateStance[];
  /** Leader-proposed output schema for the synthesis step. */
  outputShape: OutputShape;
  /**
   * Leader-proposed initial round budget (1–5). Defaults to 3 when the
   * planner omits it. The debate loop may extend up to a hard ceiling when
   * the leader evaluation requests `extendRounds`.
   */
  plannedRounds?: number;
}

export interface EnhancedCouncilOutcome {
  /** Authoritative intent kind — bounded by {@link IntentKind}. Source: debatePlan.outputShape.kind. */
  type: IntentKind;
  summary: string;
  /** Dynamic sections — keys mirror {@link OutputShape.sections}. */
  sections?: Record<string, unknown>;
  // Back-compat fields. Synthesizer fills whichever match the shape.
  agreed?: string[];
  tradeoffs?: string[];
  recommendation?: string;
  actionItems?: string[];
  planUpdate?: string;
  resolvedQuestion?: { question: string; answer: string };
  plan?: ActionPlan;
  /**
   * Model-first post-debate options. The leader synthesis picks 2-4 actions
   * from the wired handler vocabulary that FIT this debate's intent (a bug
   * investigation vs an evaluation vs a plan warrant different follow-ups),
   * ordered best-first. Rendered as the post-debate askcard instead of the
   * old fixed "accept / research / apply" template. Empty/absent → index.ts
   * falls back to the deterministic option set.
   */
  nextActions?: Array<{ action: PostDebateActionId; label: string; reason?: string }>;
}

export type CouncilTrustLevel = "high" | "degraded" | "invalidated";
export type CouncilFailureClass = "none" | "synthesis_failed" | "partial_panel" | "criteria_unmet" | "ungrounded";
export type CouncilDegradationKind = "partial_panel" | "accepted_open_criteria" | "evidence_gap";
export type CouncilTransitionAction = "continue" | "degrade" | "hard_stop";

export interface PhaseOutcomeEnvelope {
  outcome: EnhancedCouncilOutcome | null;
  trustLevel: CouncilTrustLevel;
  failureClass: CouncilFailureClass;
  degradationKinds: CouncilDegradationKind[];
  canContinueNominally: boolean;
  decisionBasis: "debate" | "fallback" | "none";
  visibilityMessage?: string;
}

export function buildPhaseOutcomeEnvelope(input: {
  outcome: EnhancedCouncilOutcome | null;
  synthesisFailReason?: string;
  participantCount: number;
  activeCount: number;
  evidenceDensity?: number;
  taggedClaims?: number;
  unmetCriteriaCount?: number;
  acceptedEscalation?: boolean;
}): PhaseOutcomeEnvelope {
  if (!input.outcome) {
    return {
      outcome: input.outcome,
      trustLevel: "invalidated",
      failureClass: "synthesis_failed",
      degradationKinds: [],
      canContinueNominally: false,
      decisionBasis: "none",
      visibilityMessage: input.synthesisFailReason
        ? `Council could not produce a validated structured outcome: ${input.synthesisFailReason}`
        : "Council could not produce a validated structured outcome.",
    };
  }

  const degradationKinds: CouncilDegradationKind[] = [];
  let failureClass: CouncilFailureClass = "none";

  if (input.activeCount < input.participantCount) {
    degradationKinds.push("partial_panel");
    failureClass = "partial_panel";
  }
  if ((input.unmetCriteriaCount ?? 0) > 0 && input.acceptedEscalation) {
    degradationKinds.push("accepted_open_criteria");
    failureClass = failureClass === "none" ? "criteria_unmet" : failureClass;
  }
  if ((input.taggedClaims ?? 0) > 0 && (input.evidenceDensity ?? 0) <= 0) {
    degradationKinds.push("evidence_gap");
    failureClass = failureClass === "none" ? "ungrounded" : failureClass;
  }

  const trustLevel: CouncilTrustLevel = degradationKinds.length > 0 ? "degraded" : "high";
  const notes: string[] = [];
  if (degradationKinds.includes("partial_panel")) {
    notes.push("one or more panelists failed, so the decision was synthesized from a partial panel");
  }
  if (degradationKinds.includes("accepted_open_criteria")) {
    notes.push("the debate ended with accepted open success criteria");
  }
  if (degradationKinds.includes("evidence_gap")) {
    notes.push("grounding stayed weak: tagged claims were not backed by confirmed evidence");
  }

  return {
    outcome: input.outcome,
    trustLevel,
    failureClass,
    degradationKinds,
    canContinueNominally: trustLevel === "high",
    decisionBasis: degradationKinds.length > 0 ? "fallback" : "debate",
    visibilityMessage: notes.length > 0 ? `Decision quality degraded: ${notes.join("; ")}.` : undefined,
  };
}

export function resolvePhaseOutcomeTransition(
  envelope: PhaseOutcomeEnvelope,
  requestedAction: PostDebateActionId | "retry_synthesis" | "refine" | "" | undefined,
): CouncilTransitionAction {
  if (envelope.trustLevel === "invalidated") return "hard_stop";
  // `!requestedAction` already covers both "" and undefined — an explicit
  // `=== ""` after it is a dead branch (TS2367).
  if (!requestedAction || requestedAction === "save_exit" || requestedAction === "ask_followup") {
    return "continue";
  }
  if (requestedAction === "retry_synthesis" || requestedAction === "refine") {
    return envelope.trustLevel === "high" ? "continue" : "degrade";
  }
  return envelope.canContinueNominally ? "continue" : "degrade";
}

/**
 * Post-debate actions the leader may recommend. Bounded to handlers wired in
 * index.ts's post-debate switch — the model selects/orders/labels FROM this
 * vocabulary, it cannot invent new actions. Context-only actions
 * (retry_synthesis on failure, refine on empty sections) are added by index.ts,
 * not the model.
 */
export type PostDebateActionId =
  | "ask_followup"
  | "implement"
  | "save_exit"
  /**
   * Persist the outcome and hand control back to the session with the synthesis
   * enriched into the message history (appendCompletedTurn), so the agent keeps
   * working on the ORIGINAL task using the debate's trusted conclusion as
   * context. The right default for a pure discussion / hard-problem debate whose
   * deliverable is the conclusion itself. Behaves like save_exit at the handler
   * level (falls through to persistence) — the distinction is intent + framing.
   */
  | "continue_session";

// ── Config ───────────────────────────────────────────────────────────────────

/**
 * C2 — one round's item-scoped focus (`CouncilConfig.perRoundFocus`). A
 * caller normally builds `text` with `buildItemDebateTopic`
 * (item-debate-topic.ts) from a C1-selected `DebatableItem`
 * (product-loop/debatable-items.ts), but `runDebate` only needs this shape —
 * it never imports the topic builder or the selector itself.
 */
export interface ItemDebateFocus {
  /** Attributes the round record (`CouncilRoundRecord.itemId`) back to the
   * selecting item — typically a `DebatableItem.id`. */
  id: string;
  /**
   * The round's focus text, already bounded by the caller. Empty/whitespace-
   * only → `runDebate` skips this entry (with a status note) rather than
   * send an empty-focus round.
   */
  text: string;
}

export interface CouncilConfig {
  topic: string;
  conversationContext: string;
  leaderModelId: string;
  participants: CouncilParticipant[];
  /** Leader-proposed plan; if absent, debate falls back to role-only prompts. */
  debatePlan?: DebatePlan;
  signal?: AbortSignal;
  observer?: ProcessMessageObserver;
  skipClarification?: boolean;
  userModelMessage?: ModelMessage;
  /** When true, runDebate skips the research phase even if the leader requested it (user override). */
  researchSkipOverride?: boolean;
  /**
   * Leader's pre-computed "is research needed?" decision from runCouncil. When set,
   * runDebate reuses it instead of re-running the classifier LLM call — avoids a
   * duplicate leader-tier call per run plus a possible contradiction with the
   * user-facing skip card. Undefined for direct runDebate callers/tests (they re-evaluate).
   */
  leaderNeedsResearch?: boolean;
  /**
   * F3 — receives one entry each time a leader control step inside the debate
   * (research-need evaluation, round evaluation) falls back to a default.
   */
  onDegraded?: CouncilDegradedSink;
  /**
   * When true, the working directory has no source code yet.
   *
   * This is a HINT into the research-mode decision, not the decision itself:
   * `runDebate` combines it with the web tier that `pickResearchWebModel`
   * reports at each research call (`decideInternetFirst`, research-mode.ts).
   * It was previously named `internetFirst` and WAS the whole decision, which
   * let an empty workspace with no Tavily key and no web-native model render
   * "lead with documentation and search" next to research()'s own
   * "no working web-search capability" gap warning.
   */
  repoIsEmpty?: boolean;
  /**
   * When true, the turn is an out-of-repo ("external") question: runDebate skips
   * the research phase AND grounding-verify so no council sub-path reads the repo.
   * Council still convenes + debates + synthesizes on model knowledge.
   */
  externalTopic?: boolean;
  /**
   * S1c — the project directory grounding-verify citations are resolved
   * against (file exists, line in range). Undefined → process.cwd().
   */
  cwd?: string;
  /** When true, leader sub-tasks downshift to cheaper tier models on the same provider. */
  costAware?: boolean;
  /**
   * FC3 — this council's cost budget. When omitted, runDebate builds one from
   * `llm.councilStats` (baseline = spend at debate start); with neither it is inert.
   */
  budget?: CouncilBudgetGuard;
  /**
   * Feature B — council debate language override. When set, runDebate uses this
   * instead of reading `getCouncilLanguage()` from settings. Values: "auto"
   * (follow the brief's language), "english" (historical English-only debate),
   * or any locale label. Undefined → resolved from the user setting.
   */
  debateLanguage?: string;
  /**
   * Enclosing council run id (= sessionId). Used only as the correlationId on the
   * observe-only `council-turn-length` harness event so per-turn length samples can
   * be grouped by run. Optional: direct callers/tests may omit it (falls back to a
   * stable literal); has no effect on debate behaviour.
   */
  runId?: string;
  /**
   * B4 interactive escalation channel. When wired, a debate about to STOP with
   * pinned criteria still unmet (leader gave up or hit the ceiling) hands the
   * decision to the user via a council_question askcard instead of silently
   * synthesizing a partial outcome. Optional: headless/direct callers omit it and
   * the debate falls through to the diagnostic closing verdict unchanged. Same
   * responder the clarifier + post-debate askcards use.
   */
  respondToQuestion?: QuestionResponder;
  /**
   * When true, the mid-debate escalation askcard (runEscalationPrompt) is
   * auto-accepted WITHOUT emitting a blocking council_question card. Set by the
   * agent-convened callers (`convene_council`, the `runDebate` builtin), which
   * run the council autonomously mid-agent-turn: there is no interactive user
   * answering the escalation, so a card would hang the tool call. Auto-accept =
   * conclude with the best synthesis so far.
   *
   * Fed from `RunCouncilOptions.suppressPreDebateCards` — renamed from
   * `convenePath` (2026-08-06, C2) because that name described the CALLER, not
   * the condition, and the same flag was being reused for four unrelated
   * suppressions. The condition is "no human is present to answer a blocking
   * card before the debate concludes".
   *
   * D6: also fed from `RunCouncilOptions.sprintPlanningMode` — that flag is
   * the SAME "no human is present" condition for `/ideal`'s sprint-internal
   * councils (sprint-planning in sprint-runner.ts, the per-item debate in
   * item-debate-runner.ts), and every other askcard-gating site in
   * council/index.ts already ORs it with `suppressPreDebateCards`. This one
   * didn't, which let a sprintPlanningMode debate with pinned success
   * criteria open the mid-debate escalation card and block an unattended run.
   */
  autoAcceptEscalation?: boolean;
  /**
   * C (mid-debate checkpoint) — directory to persist the per-round debate
   * checkpoint (`debate-checkpoint.json`), normally the run dir
   * `.muonroi-flow/runs/<runId>`. When set, runDebate snapshots its state after
   * each completed round and deletes it on normal completion. Unset → no
   * checkpointing (direct callers/tests).
   */
  checkpointDir?: string;
  /**
   * C — a prior checkpoint to resume from. When present AND it matches this
   * debate (same problem statement + panel), runDebate skips the research +
   * opening phases and the already-completed rounds, restoring the accumulated
   * transcript, and continues from the last completed round. Ignored on mismatch.
   */
  resumeCheckpoint?: import("./debate-checkpoint.js").DebateCheckpoint;
  /**
   * #2 — isolated research bridge. When wired (interactive /council + auto-
   * council), the initial/mid-debate research phase runs in a budget-capped
   * explore sub-agent (near-empty context, independent compaction) instead of
   * an in-process 15-step generateText that accretes tool clutter into the
   * council thread. Optional: headless/direct callers/tests omit it and research
   * falls back to `llm.research`.
   */
  runIsolatedTask?: IsolatedTaskRunner;
  /**
   * Sprint-2 item 3 — per-stance recall at debate opening. When wired, runDebate
   * calls this once before opening statements with the panel's stances/roles and
   * a query; the returned per-role seed text is folded into each participant's
   * opening context so every stance opens grounded in the prior experience its
   * lens cares about (the EE server weights recall collections by stance).
   * Optional: headless/direct callers/tests omit it and openings run unchanged.
   */
  stanceRecall?: (roles: string[], query: string) => Promise<Map<string, string>>;
  /**
   * C2 — per-round item scoping: let one debate argue ONE item per round
   * instead of the whole plan every round, so per-item argument costs roughly
   * one debate, not N debates. When set and non-empty (after `runDebate`
   * drops any entry whose `text` is empty/whitespace-only — skipped with a
   * status note, never sent as an empty prompt), round N argues
   * `perRoundFocus[N-1]`'s text INSTEAD OF `debatePlan.plannedRounds`: the
   * round count becomes this list's length, capped at the same round
   * ceiling `resolveDebateRoundBudget` would otherwise apply (documented +
   * tested at the cap). The debate's SHARED topic (`spec.problemStatement`)
   * still appears in every prompt exactly as it does today — a per-round
   * focus narrows what that round additionally argues, it never replaces or
   * hides the plan. A round beyond this list's length (e.g. a leader-granted
   * extension past every item) falls back to arguing the whole plan, same as
   * an unscoped debate. Absent, or present but empty/entirely-empty-text →
   * every prompt, round count and yield is byte-identical to the no-override
   * path.
   *
   * C5 — production caller: `product-loop/item-debate-runner.ts`, forwarded
   * through `RunCouncilOptions.perRoundFocus` (`council/index.ts`).
   */
  perRoundFocus?: readonly ItemDebateFocus[];
}

// ── Persisted Council Memory ─────────────────────────────────────────────────

/**
 * JSON shape persisted as `[Council Memory] {...}` in the session messages.
 * Loaded on follow-up turns so the agent can answer "who is the leader?",
 * "what did the X role say?", and cite specific positions.
 */
/**
 * F3 — one leader control step that failed and fell back to a host default
 * (default roster, FALLBACK_PLAN, "research needed", eval-unavailable, …).
 * Council probes 1/2 (2026-12-16) ran on such defaults while the record still
 * said `confidence: high`. `reason` is `describeError(err).message`.
 */
export interface CouncilDegradedStep {
  phase: string;
  reason: string;
  /**
   * "degraded" (default when absent — every pre-severity record): the run used
   * a host default in place of a leader decision; caps confidence, shows
   * DEGRADED and is never plan admission. "recovered": the fallback is
   * conservative or another model stood in; recorded and shown as RECOVERED,
   * nothing more.
   */
  severity?: "degraded" | "recovered";
}
export type CouncilDegradedSink = (step: CouncilDegradedStep) => void;

/**
 * S1d — how the member tier policy treated flagship (catalog tier "premium")
 * models on this run's panel. Members default to balanced/fast; a flagship
 * member stays only on a user pin (roleModels), a leader-stated reason in the
 * panel selection output, or when the pool has no cheaper model to keep the
 * panel runnable. Written to the council trace only when a flagship was
 * involved. The leader's own model is never subject to this policy.
 */
export interface CouncilPanelTierDecision {
  /** "leader_selection": the leader's task-aware pick; "default_roster": the resolved fallback roster. */
  source: "leader_selection" | "default_roster";
  flagshipMembers: Array<{
    model: string;
    basis: "user_pin" | "leader_reason" | "no_cheaper_candidate";
    /** The leader's stated `flagshipReason` (basis "leader_reason" only). */
    reason?: string;
  }>;
  /** Flagship picks removed from the members; `replacedBy` absent = dropped without a replacement. */
  excludedFlagship: Array<{ model: string; replacedBy?: string }>;
}

/**
 * FC3 — what one council run spent, from the same per-call usage the council
 * already records (`recordCouncilUsage`), priced from the model catalog only.
 * Covers every call made through the council's own `CouncilLLM`; work run in an
 * isolated sub-agent (`runIsolatedTask`: isolated research, grounding-verify) is
 * billed to the session by the sub-agent runner and is NOT attributed here.
 */
export interface CouncilCost {
  usd: number;
  /** Total input tokens (cached tokens included). */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Spend per call kind: `generate` (leader/control), `structured`, `debate`, `research`. */
  byPhase: Record<string, { usd: number; calls: number }>;
  /** Calls made on a model with no published price (custom provider); their usd is not a cost. */
  unpricedCalls?: number;
  /** True when `unpricedCalls > 0`: `usd` is only a lower bound, so the cost line says `unknown`. */
  unpriced?: boolean;
}

/**
 * FC3 — the council cost budget was exceeded and optional work was skipped.
 * Synthesis always runs; a budget stop is NOT a degraded run (F3).
 */
export interface CouncilBudgetStop {
  /** Council spend when the first optional step was skipped. */
  atUsd: number;
  budgetUsd: number;
  /** Optional steps not started: `mid_research`, `grounding_verify`, `round_extension`, … */
  skipped: string[];
}

/** FC3 — per-council budget check handed to the debate loop. */
export interface CouncilBudgetGuard {
  /** True once this council's spend passes the budget (always false when disabled). */
  exceeded(): boolean;
  /** Record an optional step that was not started because the budget is spent. */
  skip(what: string): void;
  /** The recorded stop, or undefined when nothing was skipped. */
  stop(): CouncilBudgetStop | undefined;
}

export interface CouncilMemoryRecord {
  topic: string;
  spec: ClarifiedSpec;
  debatePlan: DebatePlan;
  leaderModel: string;
  participants: Array<{ role: string; model: string; stance?: DebateStance }>;
  finalPositions: Array<{ role: string; position: string }>;
  /** Role-indexed per-round archive — enables citation by role/round on follow-ups. */
  archive: DebateArchiveEntry[];
  synthesis: string;
  confidence: {
    level: "high" | "medium" | "low";
    evidenceDensity: number;
    rounds: number;
  };
  /**
   * F3 — leader control steps that fell back during this run. Always written
   * (empty when healthy); absent on records written before F3, which read as
   * not degraded. Non-empty caps `confidence.level` at "low".
   */
  degraded?: CouncilDegradedStep[];
  /** S1d — flagship member decisions; absent when no flagship model was involved. */
  panelTierPolicy?: CouncilPanelTierDecision;
  /**
   * F6 — set only when the critic/adversarial stance ran on the model that authored the
   * plan under review because no other eligible model existed. Absent otherwise.
   */
  criticIsAuthor?: true;
  /** T-obs — the grounding-verify citation check; absent when the pass did not run. */
  groundingVerify?: CouncilGroundingVerifyTrace;
  /** FC3 — what this council spent (see {@link CouncilCost}). */
  cost?: CouncilCost;
  /** FC3 — present only when the cost budget skipped optional work. Not a degraded marker. */
  budgetStop?: CouncilBudgetStop;
  stats: { calls: number; durationMs: number; phases: Array<{ name: string; durationMs: number }> };
  timestamp: string;
}

// ── Stats ────────────────────────────────────────────────────────────────────

export interface CouncilStats {
  calls: number;
  startMs: number;
  phases: Array<{ name: string; durationMs: number }>;
  /**
   * FC3 — running spend of every call made through the `CouncilLLM` that owns this
   * stats object (see {@link CouncilCost}). A stats object shared by several
   * councils (the product loop) accumulates across them; per-council figures are
   * deltas from a snapshot taken at the council's start.
   */
  cost?: CouncilCost;
  /**
   * Set by `runCouncil` immediately before it resolves to a bailed or empty
   * result, naming WHY. Threaded back to the caller through this stats object
   * (passed by reference via `RunCouncilOptions.councilStats`) because the
   * generator's return value collapses every early-bail path AND a genuinely
   * empty synthesis to the same bare `null` — a caller that needs to tell "no
   * reachable provider" apart from "synthesis ran four times and came back
   * empty" (measured live, session 1f9f57415170 / run mu3ks8zwe8d5) reads this
   * instead of guessing from one blanket message. See sprint-runner.ts's
   * sprint-planning failure message, which is the reason this exists.
   */
  bailReason?: {
    kind: "no-reachable-participants" | "no-openings" | "aborted" | "empty-synthesis";
    detail: string;
  };
  /**
   * S3a — the raw action-item objects (`{step, owner_lens, time_estimate,
   * depends_on, acceptance_criteria}` or plain strings) produced under
   * `RunCouncilOptions.sprintPlanningMode`, threaded back through this stats
   * object (same by-reference pattern as `bailReason`) BEFORE the fast path's
   * `synthesizePlanFromActionItems` flattens them into `planSynthesis` prose.
   * `sprint-runner.ts` passes these into `buildSprintPlanArtifact`
   * (`sprint-plan-artifact.ts`) so `sprints/<n>-plan.json` keeps real structure
   * (ids, dependsOn) the flattened text loses. Set only when sprintPlanningMode
   * is set; unset in every other call shape.
   */
  structuredActionItems?: unknown[];
  /**
   * D6 — the debate's own `DebateState.escalation` (see that field's doc),
   * threaded back through this by-reference stats object the same way
   * `bailReason` / `structuredActionItems` already are, so a caller that never
   * sees the internal `DebateState` (item-debate-runner.ts calls `runCouncil`,
   * which returns only a `string | null`) can still tell whether the debate
   * stopped with unmet pinned criteria and how that stop was resolved. Set
   * only when the debate actually reached an escalation boundary; absent when
   * every pinned criterion was met or the debate had none pinned.
   */
  escalation?: { action: "extend" | "accept" | "rescope"; grantedRounds?: number; auto?: boolean };
  /**
   * F3b — the same leader-fallback steps as {@link CouncilMemoryRecord.degraded}, threaded
   * back through this by-reference stats object (like `bailReason` / `escalation`) for
   * callers that never see the record: the /ideal sprint-planning and item-debate councils
   * call `runCouncil` without `onCouncilRecord`. Written once, when the record is built;
   * absent when the council bailed before that. A budget stop (FC3) is NOT recorded here.
   * Judge it with `hasDegradingStep` — recovered-only steps are healthy.
   */
  degraded?: CouncilDegradedStep[];
}

// ── LLM abstraction ──────────────────────────────────────────────────────────

export type ToolTraceEmitter = (traceText: string) => void;

/** Observed SDK tool result, not a participant's claim that a tool ran. */
export interface CouncilToolResult {
  toolCallId: string;
  toolName: string;
  input: unknown;
  output: unknown;
}
export type CouncilToolEvidenceSink = (
  result: CouncilToolResult & { modelId: string; phase: "debate" | "research" },
) => void | Promise<void>;

/**
 * Token usage snapshot from a single model call.
 * Optional side-channel for callers (e.g. sprint-runner) that need real token
 * counts instead of chars/4 estimates for cap accounting.
 */
export interface CouncilCallUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export type UsageCallback = (usage: CouncilCallUsage) => void;

/**
 * Post-mortem shape of ONE `CouncilLLM.generate` call.
 *
 * Exists to answer a question the logs could not (measured 2026-09-09): three
 * candidates were recorded as `reason: "empty-completion"` within 5ms of each
 * other. `tracedGenerate` throws when the call errors, so an empty completion
 * means `generate` RETURNED "" successfully — but nothing in the record said
 * whether a request had actually gone out. "The provider returned nothing" and
 * "we never called the provider" produced the identical log line.
 *
 * Every field here is sourced from something the call actually observed; none
 * is inferred. `requestIssued` is set at the moment the SDK call is entered, so
 * `requestIssued:false` is positive proof the empty string came from a
 * short-circuit BEFORE the network, not from the provider.
 */
export interface CouncilGenerateDiagnostics {
  /** Wall-clock ms from entry of `generate` to its return/throw. */
  durationMs: number;
  /** True when the mock-LLM harness answered instead of a provider. */
  viaMock: boolean;
  /** True once the SDK stream call was actually entered (post key/runtime resolution). */
  requestIssued: boolean;
  /** How many times the SDK call was entered (>1 means `withVisibleRetry` retried). */
  sdkAttempts: number;
  /** Characters received through the stream `onDelta` callback. 0 with `requestIssued:true` = the provider answered with nothing. */
  streamedChars: number;
  /** Length of the provider text BEFORE `stripThinkBlocks`. */
  rawTextChars: number;
  /** Length of the text actually returned to the caller (post `stripThinkBlocks`). */
  textChars: number;
  /** Provider-reported finish reason, when the SDK surfaced one. */
  finishReason?: string;
  /** Provider-reported output tokens, when the SDK surfaced usage. */
  outputTokens?: number;
  /** `signal.aborted` sampled at entry — true means the attempt began already cancelled. */
  signalAbortedAtStart: boolean;
  /** `signal.aborted` sampled at exit. */
  signalAbortedAtEnd: boolean;
}

export type GenerateDiagnosticsCallback = (diagnostics: CouncilGenerateDiagnostics) => void;

export interface CouncilLLM {
  generate(
    modelId: string,
    system: string,
    prompt: string,
    maxTokens?: number,
    onUsage?: UsageCallback,
    /**
     * User-abort signal. Threaded so a mid-council cancel (Esc/Ctrl-C) aborts
     * the in-flight generate call. Trailing+optional for back-compat — existing
     * positional callers/mocks are unaffected. See withCouncilSignal in index.ts.
     */
    signal?: AbortSignal,
    /**
     * Per-call forensics sink (see {@link CouncilGenerateDiagnostics}). Trailing
     * + optional so every existing literal test mock keeps satisfying the
     * interface. Diagnostics only — nothing in the product path reads it.
     */
    onDiagnostics?: GenerateDiagnosticsCallback,
  ): Promise<string>;
  /**
   * Schema-validated generation over the STREAMING transport, with the same
   * council runtime/providerOptions (stage, cache key) as generate/debate. A
   * non-stream structured call 400s on the codex/oauth backend ("Stream must be
   * set to true"). Optional so literal test mocks and non-council adapters keep
   * compiling; callers fall back to `generate` + JSON parsing when absent.
   * Rejects when the model's output does not satisfy `schema`.
   */
  generateStructured?<T>(
    modelId: string,
    system: string,
    prompt: string,
    schema: ZodType<T, unknown>,
    signal?: AbortSignal,
    onUsage?: UsageCallback,
  ): Promise<T>;
  research(
    modelId: string,
    topic: string,
    conversationContext: string,
    signal?: AbortSignal,
    persistTrace?: ToolTraceEmitter,
    options?: { internetFirst?: boolean },
    onUsage?: UsageCallback,
  ): Promise<string>;
  debate(
    modelId: string,
    system: string,
    prompt: string,
    signal?: AbortSignal,
    persistTrace?: ToolTraceEmitter,
    options?: { enableVerificationTools?: boolean },
    onUsage?: UsageCallback,
  ): Promise<{ text: string; toolCalls: Array<{ toolName: string; result?: unknown }> }>;
  /**
   * Session-scoped entitlement/auth blocklist (see model-blocklist.ts) — true
   * when `modelId` just failed non-retryably (401/403 + SDK isRetryable:false)
   * earlier in this session, so callers walking a candidate list should skip
   * it rather than burn the same rejected call again. Optional so every
   * existing literal `CouncilLLM` test mock (which never implements it) keeps
   * compiling — `llm.isModelBlocked?.(id)` reads as `undefined` (falsy) there,
   * i.e. "not blocked", which is the correct default for a mock with no
   * blocklist wired up.
   */
  isModelBlocked?(modelId: string): boolean;
  /**
   * Consume the one-shot "tell the user about this block" flag for `modelId`.
   * Returns the warning text the FIRST time it's called for a blocked model in
   * this scope, and `undefined` on every call after that (or when the model
   * isn't blocked) — so a run that retries the same model across many calls
   * surfaces the warning once, not once per call.
   */
  takeModelBlockWarning?(modelId: string): string | undefined;
  /**
   * FC3 — the stats object this LLM bills into (set by `createCouncilLLM`). Lets
   * the debate loop read running spend without a second accounting path. Absent
   * on mocks, which therefore have no cost budget.
   */
  councilStats?: CouncilStats;
}

/**
 * U1 — transcript Q&A pairing. `wasAnsweredByCard`, when present, is an
 * optional side-channel a caller can attach onto the SAME function value
 * passed as `respondToQuestion`: it reports (consume-on-read) whether a given
 * `questionId`'s answer already arrived WITH its question text — which today
 * only happens when the interactive UI card answered it (see
 * `CouncilManager.respondToQuestion`'s `questionText` param; headless's
 * `handleCouncilChunk` never passes it). Every echo site
 * (`clarifier.ts`, `council/index.ts`) checks this right after `await
 * respondToQuestion(id)` and skips its own `\n  ↳ <answer>\n` chunk when true
 * — the UI already rendered a paired question+answer record, so echoing again
 * would duplicate the answer with no question (the U1 defect). Undefined
 * (every test mock, every non-UI-wired responder, and headless) means "keep
 * echoing" — the pre-U1, backward-compatible default.
 */
export type QuestionResponder = ((questionId: string) => Promise<string>) & {
  wasAnsweredByCard?: (questionId: string) => boolean;
  /**
   * Withdrawal — the counterpart to a waiter GIVING UP on `questionId` before
   * an answer arrived (deadline elapsed, the run aborted, or an error tore the
   * turn down). Optional so every existing test mock and every non-UI-wired
   * responder keeps compiling: undefined means "no withdrawal channel", the
   * pre-existing behaviour.
   *
   * When present (see `CouncilManager.createQuestionResponder`), calling this
   * does two things atomically: it removes any resolver still registered for
   * `questionId` (so a LATE answer can no longer silently resolve a promise
   * nobody is listening to any more — see `respondToQuestion`'s stale-answer
   * branch), and it records `questionId` as withdrawn so that late answer is
   * reported instead of swallowed.
   *
   * A caller that withdraws a question is responsible for ALSO telling the UI,
   * by yielding a `council_question_withdrawn` StreamChunk (see
   * `src/product-loop/undebated-criteria-gate.ts`'s timeout branch for the
   * canonical example) — this method alone only fixes the backend leak, it
   * does not touch anything already rendered on screen.
   */
  withdraw?: (questionId: string, reason: string) => void;
};
export type PreflightResponder = (preflightId: string) => Promise<boolean>;
