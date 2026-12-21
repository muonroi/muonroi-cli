/** Define the council question, preflight and phase event contracts. */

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
