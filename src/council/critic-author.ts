/**
 * src/council/critic-author.ts
 *
 * F6 — keep the critic/adversarial stance off the model that authored the plan
 * under review. A model critiquing its own plan is a weaker critic (morning run:
 * the plan-review council's "Critical Reviewer" ran on the very model that wrote
 * PLAN.md). Pure and catalog-driven: no model or provider id is named here; the
 * pool (`buildCouncilCandidatePool`) supplies provider and tier.
 *
 * Resolution order, stopping at the first that works:
 *   1. swap stances with another panel member whose model is not the author's
 *      (a different provider preferred over a sibling model) — the panel, and so
 *      the S1d member tier policy, is untouched;
 *   2. give the critic seat an unused pool model that is not the author's, not
 *      blocked, and not premium unless the user pinned it (same S1d rule), a
 *      different provider preferred, balanced before fast before untiered;
 *   3. neither exists → keep the assignment and report `criticIsAuthor: true`.
 */

import type { CouncilCandidate } from "./leader.js";
import type { CouncilParticipant } from "./types.js";

/** Stance names/lenses that mark the adversarial seat (the planner phrases them freely). */
const CRITIC_STANCE = /\b(critic\w*|adversar\w*|skeptic\w*|devil'?s|red[- ]?team\w*|stress[- ]?test\w*)/i;

/** The adversarial seat: a stance NAMED as one, else (planners vary) one whose lens says so. */
function findCriticIndex(active: readonly CouncilParticipant[]): number {
  const byName = active.findIndex((p) => p.stance && CRITIC_STANCE.test(p.stance.name));
  return byName >= 0 ? byName : active.findIndex((p) => p.stance && CRITIC_STANCE.test(p.stance.lens));
}

export interface CriticAuthorResult {
  active: CouncilParticipant[];
  /** True only when the critic still runs on the author's model and no alternative existed. */
  criticIsAuthor?: true;
  /** What changed, for the log; absent when the assignment was already fine. */
  action?: "swapped" | "replaced";
}

export function separateCriticFromAuthor(args: {
  active: readonly CouncilParticipant[];
  authorModelId: string;
  pool: readonly CouncilCandidate[];
  pinned: ReadonlySet<string>;
  isBlocked: (modelId: string) => boolean;
}): CriticAuthorResult {
  const active = args.active.map((p) => ({ ...p }));
  const criticIdx = findCriticIndex(active);
  if (criticIdx < 0 || active[criticIdx]!.model !== args.authorModelId) return { active };

  const providerOf = new Map(args.pool.map((c) => [c.model, c.provider]));
  const authorProvider = providerOf.get(args.authorModelId);
  const otherProvider = (model: string) => {
    const provider = providerOf.get(model);
    return provider !== undefined && authorProvider !== undefined && provider !== authorProvider ? 0 : 1;
  };

  // 1 — swap stances with a panel member that is not the author's model.
  let swapWith = -1;
  active.forEach((p, i) => {
    if (i === criticIdx || p.model === args.authorModelId || args.isBlocked(p.model)) return;
    if (swapWith < 0 || otherProvider(p.model) < otherProvider(active[swapWith]!.model)) swapWith = i;
  });
  if (swapWith >= 0) {
    const criticStance = active[criticIdx]!.stance;
    active[criticIdx] = { ...active[criticIdx]!, stance: active[swapWith]!.stance };
    active[swapWith] = { ...active[swapWith]!, stance: criticStance };
    return { active, action: "swapped" };
  }

  // 2 — an unused, non-author pool model that satisfies the S1d tier policy.
  const used = new Set(active.map((p) => p.model));
  const tierRank = (tier?: string) => (tier === "balanced" ? 0 : tier === "fast" ? 1 : 2);
  const replacements = args.pool.filter(
    (c) =>
      c.model !== args.authorModelId &&
      !used.has(c.model) &&
      !args.isBlocked(c.model) &&
      (c.tier !== "premium" || args.pinned.has(c.model)),
  );
  replacements.sort((a, b) => otherProvider(a.model) - otherProvider(b.model) || tierRank(a.tier) - tierRank(b.tier));
  const next = replacements[0];
  if (next) {
    active[criticIdx] = { ...active[criticIdx]!, model: next.model };
    return { active, action: "replaced" };
  }

  // 3 — nothing better exists; keep the seat and say so.
  return { active, criticIsAuthor: true };
}
