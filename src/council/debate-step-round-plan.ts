/**
 * runDebate's round-plan step.
 *
 * One job: resolve how many rounds this debate gets before the first one starts:
 * the planner's budget under the kind cap and the absolute ceiling, or one round
 * per scoped item (`CouncilConfig.perRoundFocus`), and tell the user and the rail.
 */
import type { StreamChunk } from "../types/index.js";
import { ABSOLUTE_MAX_ROUNDS, absoluteMaxRounds, resolveDebateRoundBudget } from "./debate-budget.js";
import type { DebateEnv, DebateRoundPlan, DebateRunState } from "./debate-run-state.js";

export async function* runRoundPlanStep(
  env: DebateEnv,
  state: DebateRunState,
): AsyncGenerator<StreamChunk, DebateRoundPlan, unknown> {
  const { config, debatePlan } = env;
  // ── Phase 2: Dynamic discussion rounds ─────────────────────────────────────
  // Leader-decided round budget: planner proposes an initial value, leader
  // evaluation can extend it via `extendRounds`, capped at the hard ceiling.
  //
  // implementation_plan kind gets a kind-specific cap of 3 rounds. Observed
  // sessions (f83c278f2162, ea13da132dec) showed that R4 on implementation
  // topics never added new content — it was always "Final Confirmation /
  // Lock Confirmed" wrappers. The kind-cap saves ~150s with zero quality
  // loss on this kind. Other kinds (investigation, exploration) may
  // legitimately benefit from a 4th round of evidence-gathering, so the
  // absolute ceiling still applies there.
  const planKind = debatePlan?.outputShape?.kind;
  const {
    maxRounds: plannedMaxRounds,
    effectiveCeiling,
    kindCapped,
  } = resolveDebateRoundBudget(planKind, debatePlan?.plannedRounds);
  state.maxRounds = plannedMaxRounds;
  // C2 — per-round item scoping (CouncilConfig.perRoundFocus). Resolved right
  // after the normal round-budget resolution and BEFORE anything below reads
  // `maxRounds`, so the no-override path (field absent, or every entry
  // filtered out) never touches it: `perRoundFocus.length` stays 0 and every
  // line below this block runs byte-identical to today. An entry whose text
  // is empty/whitespace-only is dropped here (skipped, with a status note
  // below) rather than sent as an empty-focus round.
  const rawPerRoundFocus = config.perRoundFocus ?? [];
  const skippedFocusIds: string[] = [];
  const perRoundFocus = rawPerRoundFocus.filter((f) => {
    if (f.text.trim().length > 0) return true;
    skippedFocusIds.push(f.id);
    return false;
  });
  // More items than this debate's round ceiling allows: argue the first
  // `effectiveCeiling` items and drop the rest (with a status note below)
  // rather than silently ignore the ceiling this debate otherwise enforces.
  const perRoundFocusTruncated = perRoundFocus.length > effectiveCeiling;
  // roundEmergent below reads this instead of `plannedMaxRounds` so a scoped
  // debate's own rounds are never misreported as "beyond the planned budget"
  // — only a round past the scoped item list (e.g. a leader-granted
  // extension) counts as emergent, same as the unscoped meaning of the flag.
  let effectivePlannedRounds = plannedMaxRounds;
  if (perRoundFocus.length > 0) {
    state.maxRounds = Math.min(perRoundFocus.length, effectiveCeiling);
    effectivePlannedRounds = state.maxRounds;
  }
  const ceilingNote = kindCapped
    ? ` (hard ceiling ${effectiveCeiling} for ${planKind})`
    : Number.isFinite(absoluteMaxRounds())
      ? ` (hard ceiling ${ABSOLUTE_MAX_ROUNDS})`
      : " (no round ceiling)";
  yield {
    type: "content",
    content: `\n> Leader-proposed debate budget: ${state.maxRounds} round${state.maxRounds === 1 ? "" : "s"}${ceilingNote}.\n`,
  };
  // P3 — structured budget/ceiling for the context rail. These are locals here,
  // invisible to the council entrypoint, so they ride a separate council_meta
  // patch that the UI upsert-merges with the leader/panel patch.
  yield {
    type: "council_meta",
    councilMeta: {
      roundBudget: state.maxRounds,
      // Inside `/ideal` there is no ceiling: omit it rather than send Infinity to
      // the UI (app.tsx renders any number as "up to N").
      roundCeiling: kindCapped
        ? effectiveCeiling
        : Number.isFinite(absoluteMaxRounds())
          ? ABSOLUTE_MAX_ROUNDS
          : undefined,
    },
  };
  if (skippedFocusIds.length > 0) {
    yield {
      type: "content",
      content: `\n> Skipping empty-focus item${skippedFocusIds.length === 1 ? "" : "s"} (${skippedFocusIds.join(", ")}) — no text to argue.\n`,
    };
  }
  if (perRoundFocusTruncated) {
    yield {
      type: "content",
      content:
        `\n> ${perRoundFocus.length} items selected but this debate's round ceiling allows only ${state.maxRounds} — ` +
        `arguing the first ${state.maxRounds}.\n`,
    };
  }
  return { effectiveCeiling, perRoundFocus, effectivePlannedRounds };
}
