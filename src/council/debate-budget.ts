import { getModelInfo } from "../models/registry.js";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";

/**
 * Verification tools default-on for balanced/premium tier.
 *
 * Fast tier (Flash, etc.) ALSO opts in by default — session ea13da132dec
 * showed that Flash-only stances (Browser Extension Engineer with all the
 * PDF.js technical claims) had no way to verify their own assertions when
 * tools were disabled. The empty-completion bug that originally motivated
 * the tier gate was caused by stepCountIs(4) + full bash/edit toolset; we
 * now use stepCountIs(2) + a strict 2-tool allowlist (grep, read_file) so
 * Flash can verify safely without burning step budget on exploration.
 *
 * Safety: a per-session circuit breaker (debateToolBudget below) flips
 * tools off for any model that returns empty completions twice in a row
 * while tools were enabled. After the trip the model continues tool-free
 * for the rest of the session.
 */
export function debateAllowsTools(modelId: string): boolean {
  const tier = getModelInfo(modelId)?.tier;
  return tier === "fast" || tier === "balanced" || tier === "premium";
}

/**
 * Per-session counter of consecutive empty-with-tools completions per model.
 * After 2 in a row, the model is "tool-disabled" for the rest of the session
 * (or until a non-empty response resets the counter).
 *
 * Lives on DebateState scope inside runDebate — NOT module-level, because
 * concurrent council runs on the same model must not share circuit state.
 */
export type ToolBudget = {
  emptyStreak: Map<string, number>;
  disabled: Set<string>;
};
export function makeToolBudget(): ToolBudget {
  return { emptyStreak: new Map(), disabled: new Set() };
}
export const MAX_EMPTY_WITH_TOOLS = 2;

/**
 * Hard ceiling — leader can extend `plannedRounds` up to but not past this.
 * A normal `/council` only: inside an `/ideal` run there is no round ceiling
 * (user decision: no limits) — see `absoluteMaxRounds()`.
 */
export const ABSOLUTE_MAX_ROUNDS = 8;

/** The absolute round ceiling in effect: 8 for a normal council, none inside `/ideal`. */
export function absoluteMaxRounds(): number {
  return isIdealRunUnlimited() ? Number.POSITIVE_INFINITY : ABSOLUTE_MAX_ROUNDS;
}

/** `now 5/8` in a normal council, `now 5` inside `/ideal` (no ceiling to show). */
export function roundOfCeiling(current: number, ceiling: number): string {
  return Number.isFinite(ceiling) ? `${current}/${ceiling}` : `${current}`;
}

/**
 * Whether a leader-requested or auto-remedy extension may add rounds at the last
 * planned round.
 *
 * Normal council: only below the ceiling (unchanged). Inside `/ideal` the ceiling
 * is gone, so the grant additionally requires PROGRESS — a criterion newly met
 * within the last 2 rounds (`roundsSinceProgress < 2`). Auto-remedy already
 * requires that; a leader's own `extendRounds` did not, and without a ceiling a
 * leader that keeps asking would keep a debate going forever on criteria nobody
 * is moving.
 */
export function shouldGrantRoundExtension(opts: {
  round: number;
  maxRounds: number;
  effectiveCeiling: number;
  leaderAskedExtend: boolean;
  autoRemedy: boolean;
  roundsSinceProgress: number;
}): boolean {
  if (opts.round !== opts.maxRounds) return false;
  if (!(opts.maxRounds < opts.effectiveCeiling)) return false;
  if (!opts.leaderAskedExtend && !opts.autoRemedy) return false;
  if (isIdealRunUnlimited() && opts.roundsSinceProgress >= 2) return false;
  return true;
}
/** Default initial round budget when the planner does not propose one. */
const DEFAULT_PLANNED_ROUNDS = 3;

/**
 * Per-kind hard ceiling on debate rounds — the leader may extend up to this, never
 * past it. Discussion-style debates (decision / evaluation / investigation) converge
 * fast, so capping them at 3 stops a simple "X or Y?" from burning 5-8 rounds of
 * diminishing returns. Observed live (2026-06-20): a Redis-vs-in-memory decision ran
 * 5 rounds / ~10 min on a slow provider, and the leader's own round-5 note was
 * "remaining disagreements are minor and further rounds would repeat established
 * positions" — i.e. rounds 4-5 added latency, not signal. Greenfield exploration
 * keeps more breadth (5). Kinds absent here fall back to ABSOLUTE_MAX_ROUNDS.
 */
const KIND_MAX_ROUNDS: Record<string, number> = {
  implementation_plan: 3,
  decision: 3,
  evaluation: 3,
  investigation: 3,
  exploration: 5,
};

/**
 * Resolve the initial round budget + hard ceiling from the plan's output-shape kind
 * and the planner-proposed round count. Pure + exported for unit testing the cap.
 */
export function resolveDebateRoundBudget(
  planKind: string | undefined,
  plannedRounds: number | undefined,
): { maxRounds: number; effectiveCeiling: number; kindCapped: boolean } {
  const planned = Math.max(
    1,
    typeof plannedRounds === "number" && plannedRounds > 0 ? plannedRounds : DEFAULT_PLANNED_ROUNDS,
  );
  // Inside `/ideal` the planner's round count stays the plan, but there is no
  // kind cap and no absolute ceiling (user decision: no limits). What still ends
  // such a debate: the leader's stop, convergence, the planned count unless an
  // extension is granted — and an extension needs progress (shouldGrantRoundExtension).
  if (isIdealRunUnlimited()) {
    return { maxRounds: planned, effectiveCeiling: Number.POSITIVE_INFINITY, kindCapped: false };
  }
  const kindCap = planKind !== undefined ? KIND_MAX_ROUNDS[planKind] : undefined;
  const effectiveCeiling = Math.min(ABSOLUTE_MAX_ROUNDS, kindCap ?? ABSOLUTE_MAX_ROUNDS);
  const maxRounds = Math.min(effectiveCeiling, planned);
  return { maxRounds, effectiveCeiling, kindCapped: kindCap !== undefined };
}
