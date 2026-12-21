/** Define the transcript and panel data emitted by council participants. */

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
