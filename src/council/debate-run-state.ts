/**
 * runDebate's shared types: the read-only environment and the mutable state.
 *
 * One job: define what the steps split out of debate.ts
 * (docs/superpowers/plans/2026-12-20-council-debate-split.md) share. `DebateEnv`
 * holds the read-only inputs and the collections that are only changed in place;
 * `DebateRunState` holds the values more than one step writes, shared by reference
 * instead of closing over `let`s. Every step reads those as `state.<name>`, never
 * through a local copy, so a write by one step is what the next read sees — the
 * same live-binding semantics the `let`s had.
 */
import type { CouncilRoundRecord, CouncilStanceRow, StreamChunk } from "../types/index.js";
import type { ToolBudget } from "./debate-budget.js";
import type { PanelLedger } from "./panel-ledger.js";
import type {
  ClarifiedSpec,
  CouncilBudgetGuard,
  CouncilConfig,
  CouncilGroundingVerifyTrace,
  CouncilLLM,
  CouncilParticipant,
  DebateArchiveEntry,
  DebateState,
  IsolatedTaskRunner,
  ItemDebateFocus,
  LeaderEvaluation,
} from "./types.js";

/** runDebate's setup values: inputs, derived settings and in-place collections. */
export interface DebateEnv {
  spec: ClarifiedSpec;
  config: CouncilConfig;
  llm: CouncilLLM;
  leaderModelId: CouncilConfig["leaderModelId"];
  participants: CouncilConfig["participants"];
  conversationContext: CouncilConfig["conversationContext"];
  signal: CouncilConfig["signal"];
  debatePlan: CouncilConfig["debatePlan"];
  resumeCp: CouncilConfig["resumeCheckpoint"];
  resumed: boolean;
  fallbackPool: string[];
  turnCorrelationId: string;
  researchSkipOverride: boolean;
  leaderNeedsResearch: CouncilConfig["leaderNeedsResearch"];
  repoIsEmpty: boolean;
  externalTopic: boolean;
  costAware: boolean;
  budget: CouncilBudgetGuard | undefined;
  budgetBlocks: (what: string) => boolean;
  isolatedTask: IsolatedTaskRunner | undefined;
  debateLanguage: string;
  active: CouncilParticipant[];
  openingFailures: Array<{ model: string; role: string; error: string }>;
  exchangeLogs: Map<string, string[]>;
  archive: DebateArchiveEntry[];
  citationCwd: string;
  toolBudget: ToolBudget;
  announcedDisabled: Set<string>;
}

/** The env once research ran: the context every speaker argues from + the per-speaker ledger. */
export interface DebatePanelEnv extends DebateEnv {
  enrichedContext: string;
  panelLedger: PanelLedger;
}

/** The resolved round budget the round loop reads (the round-plan step returns it). */
export interface DebateRoundPlan {
  effectiveCeiling: number;
  perRoundFocus: ItemDebateFocus[];
  effectivePlannedRounds: number;
}

/** The env the round loop and the finalize step read: panel env + round plan + loop collections. */
export interface DebateLoopEnv extends DebatePanelEnv, DebateRoundPlan {
  consecutivePairFailures: Map<string, number>;
  droppedPairKeys: Set<string>;
  debateStartedAt: number;
}

/** One round's values, fixed once the round's leader directive is composed. */
export interface RoundContext {
  round: number;
  roundRec: (state: "running" | "done", patch?: Partial<CouncilRoundRecord>) => StreamChunk;
  roundTopic: string | undefined;
  roundItemFocus: ItemDebateFocus | undefined;
  pairs: Array<{ a: CouncilParticipant; b: CouncilParticipant; key: string }>;
  steerBlock: string;
  leaderDirectiveBlock: string;
  roundDirective: string | undefined;
  stanceRoster: string[];
  roundPhaseId: string;
  p2Start: number;
}

/** What the evaluate step hands the rest of the round: the verdict (null = unavailable) + its phase. */
export interface RoundEvaluation {
  evaluation: LeaderEvaluation | null;
  evalPhaseId: string;
  evalStart: number;
}

/** The apply step's projection of an evaluation onto the pinned criteria, read by the decide step. */
export interface AppliedEvaluation {
  hasPinned: boolean;
  aligned: boolean[];
  alignedDeferred: boolean[];
  pinnedUnmet: number;
}

export interface DebateRunState {
  runningSummary: string;
  researchFindings: string | undefined;
  lastEvidenceDensity: number | undefined;
  // #3 + S1c — grounding-verify. When the debate produced weak evidence density
  // (debaters barely tagged claims, since each is capped at stepCountIs(2)), an
  // isolated explore sub-agent fact-checks the load-bearing claims and emits
  // [CONFIRMED]/[REFUTED] tags. S1c: the pass runs BEFORE the final round
  // evaluation (see the round loop) so the leader judges verified claims, and
  // its rows are fed to that evaluation and to synthesis as a separate
  // "Verified evidence" section. R29: every citation is first validated against
  // the repo (citation-validate.ts) — an unresolvable one is dropped and logged,
  // never counted toward density/tagged claims nor fed. The validated text is
  // folded into the density INPUT only (NOT into exchangeLogs, keeping the
  // persisted transcript clean). Runs at most once per debate; fires only when a
  // bridge is wired, the flag is on, the topic is in-repo, we're not aborting,
  // and grounding is genuinely weak.
  groundingVerifyRan: boolean;
  groundingVerifyText: string;
  verifiedEvidence: string | undefined;
  // T-obs — audit record of the pass, returned on the state for the council trace.
  groundingVerifyTrace: CouncilGroundingVerifyTrace | undefined;
  // Owner's Part E rule — warn at most once per debate run when NEITHER a
  // native-web model nor a Tavily key is reachable (initial research + any
  // number of mid-debate research calls would otherwise repeat the identical
  // warning every round).
  researchWebWarned: boolean;
  roundCount: number;
  /** Set from the resolved round budget before any round reads it. */
  maxRounds: number;
  // Stop debate entirely after two consecutive rounds where ≥50% of pairs fail
  // — the LLM is clearly under provider stress and more rounds won't help.
  consecutiveRoundFailures: number;
  // P5 — topic carried from the prior round's leader nextRoundFocus, shown as the
  // next round's heading in the round-grouped transcript.
  nextTopic: string | undefined;
  // B5 — prior round's aligned criteriaMet, so each round's directive/verdict
  // and the post-debate unmet-flag know what is still open. Empty before round 1
  // → the round-1 directive treats every criterion as unmet.
  lastCriteriaMet: boolean[];
  // Index-aligned to spec.successCriteria: criteria the leader judged closable
  // only AFTER the debate. Kept beside lastCriteriaMet so the escalation
  // boundary, the round receipt and the post-debate card all read one source.
  lastCriteriaDeferred: boolean[];
  // B1 — the REASON the leader gave for each criterion's last verdict, index-
  // aligned to spec.successCriteria. Fed back into the next round's evaluation so
  // the judge grades against what it already concluded instead of re-deriving
  // every criterion from a tail of the transcript. Not restored from a checkpoint
  // (the checkpoint carries the flags, not the prose) — a resumed run simply
  // shows "(no reason recorded)" until the first fresh evaluation refills it.
  lastCriteriaEvidence: string[];
  // Latest per-criterion stance rows, refreshed after each leader evaluation.
  // Carried out of the loop so the closing synthesis can name who ended the run
  // still opposing (the conclusion card's Dissent section) — a converged verdict
  // otherwise erases the position the council existed to hear argued.
  lastStanceRows: CouncilStanceRow[];
  // C2b fix — a SEPARATE, NEVER-carried deferred projection, refreshed
  // alongside `lastStanceRows` from the same (pinned, criteriaStatus) pair.
  // `lastCriteriaDeferred` below carries a prior round's `deferred:true`
  // forward when a round omits a criterion (continuity for the leader's
  // prompt, `pinnedUnmet`, the escalation open-lists, and the final
  // `finalCriteriaDeferred` output — all of which ask "is this criterion
  // still considered closable only after the debate", where persisting the
  // flag until explicitly revised is correct). `zeroEngagementCriteria` asks
  // a DIFFERENT question — "did THIS round's leader grade this criterion
  // deferred" — and needs an answer that resets to false on omission exactly
  // like `lastStanceRows`' all-null row does, or a criterion deferred once
  // would mask every later round's zero-engagement row as "excluded, not a
  // coverage miss", defeating the undebated-criteria gate F8 built. Fed only
  // to `zeroEngagementCriteria`'s two call sites below — nowhere else.
  lastRoundOwnDeferred: boolean[];
  // Defect (b) — the coverage extension is granted at most once per debate.
  coverageExtensionUsed: boolean;
  // B4 — leader auto-remedy progress tracking. `bestCriteriaMetCount` is the
  // high-water mark of pinned criteria met; `roundsSinceProgress` counts
  // consecutive evaluated rounds that produced no NEW met criterion. Auto-extend
  // fires only while progress is being made; a stuck criterion (no progress for
  // 2 rounds) stops the budget burn and drops to a diagnostic closing verdict.
  bestCriteriaMetCount: number;
  roundsSinceProgress: number;
  // B4 interactive escalation — fires at most once per debate. `escalation`
  // records the user's choice at a stop-with-unmet boundary for the DebateState.
  escalated: boolean;
  escalation: DebateState["escalation"] | undefined;
}

/**
 * The initial values are the original `let` initializers in runDebate, except maxRounds: it starts
 * at 0 and is written by the round-plan step (debate-step-round-plan.ts) before anything reads it.
 */
export function createDebateRunState(): DebateRunState {
  return {
    runningSummary: "",
    researchFindings: undefined,
    lastEvidenceDensity: undefined,
    groundingVerifyRan: false,
    groundingVerifyText: "",
    verifiedEvidence: undefined,
    groundingVerifyTrace: undefined,
    researchWebWarned: false,
    roundCount: 0,
    maxRounds: 0,
    consecutiveRoundFailures: 0,
    nextTopic: undefined,
    lastCriteriaMet: [],
    lastCriteriaDeferred: [],
    lastCriteriaEvidence: [],
    lastStanceRows: [],
    lastRoundOwnDeferred: [],
    coverageExtensionUsed: false,
    bestCriteriaMetCount: 0,
    roundsSinceProgress: 0,
    escalated: false,
    escalation: undefined,
  };
}
