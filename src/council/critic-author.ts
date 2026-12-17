/**
 * src/council/critic-author.ts
 *
 * F6 — keep the critic/adversarial stance off the model that authored the plan
 * under review. A model critiquing its own plan is a weaker critic (morning run:
 * the plan-review council's "Critical Reviewer" ran on the very model that wrote
 * PLAN.md). Pure and catalog-driven: no model or provider id is named here; the
 * pool (`buildCouncilCandidatePool`) supplies provider and tier.
 *
 * Who the author is, per entry point:
 *   - detached plan-review council (flow_plan_review): `planAuthorModelId` = the
 *     dispatching main's model. flow_plan / flow_plan_review are orchestrator-only
 *     tools (orchestration-policy.ts, the orchestrator-only tool list), so PLAN.md
 *     was written by the orchestrator, whose model is the one the council
 *     delegation is dispatched with (`options.model`).
 *   - interactive /council planner path: `plannerModelId` (plan-phase.ts
 *     runPlannerPhase writes PLAN.md on it) — see runPlanReview.
 *
 * Resolution, per critic seat on the author's model, stopping at the first that works:
 *   1. swap models with a non-critic seat on another model (a different provider
 *      preferred over a sibling) — the panel's model set, and so the S1d member
 *      tier policy, is untouched;
 *   2. give the seat an unused pool model that is not the author's, not the
 *      leader's, not blocked, and not premium unless the user pinned it (S1d rule).
 *      Provider order: a provider other than the author's that is not yet on the
 *      panel, then another provider already on it, then the author's own provider
 *      (a sibling); within that balanced before fast before untiered;
 *   3. neither exists → keep the seat and report `criticIsAuthor: true`.
 */

import type { CouncilCandidate } from "./leader.js";
import type { CouncilPanelTierDecision, CouncilParticipant } from "./types.js";

/**
 * The adversarial seat is recognised by the stance NAME only. The planner phrases
 * stances freely and the stance has no role field, and falling back to lens text
 * misfires ("critically analyse ..." on a plain analyst), so a stance whose name is
 * not adversarial is never treated as the critic.
 */
const CRITIC_STANCE_NAME =
  /\b(critic\w*|adversar\w*|skeptic\w*|sceptic\w*|contrarian\w*|challenger\w*|devil'?s|red[- ]?team\w*|stress[- ]?test\w*)/i;

export function isCriticStance(stance: CouncilParticipant["stance"]): boolean {
  return stance !== undefined && CRITIC_STANCE_NAME.test(stance.name);
}

export interface CriticSeatChange {
  action: "swapped" | "replaced";
  stance: string;
  from: string;
  to: string;
}

export interface CriticAuthorResult {
  active: CouncilParticipant[];
  /** True when at least one critic seat still runs on the author's model and no alternative existed. */
  criticIsAuthor?: true;
  /** Every seat that moved; empty when the assignment was already fine. */
  changes: CriticSeatChange[];
}

export function separateCriticFromAuthor(args: {
  active: readonly CouncilParticipant[];
  authorModelId: string;
  pool: readonly CouncilCandidate[];
  pinned: ReadonlySet<string>;
  isBlocked: (modelId: string) => boolean;
  /** The leader judges every round; a critic seat never takes its model. */
  leaderModelId?: string;
}): CriticAuthorResult {
  const active = args.active.map((p) => ({ ...p }));
  const changes: CriticSeatChange[] = [];
  let criticIsAuthor = false;

  const providerOf = new Map(args.pool.map((c) => [c.model, c.provider]));
  const authorProvider = providerOf.get(args.authorModelId);
  const differsFromAuthor = (model: string) => {
    const provider = providerOf.get(model);
    return provider !== undefined && authorProvider !== undefined && provider !== authorProvider;
  };

  for (let seat = 0; seat < active.length; seat++) {
    if (!isCriticStance(active[seat]!.stance) || active[seat]!.model !== args.authorModelId) continue;
    const stance = active[seat]!.stance!.name;

    // 1 — swap models with a non-critic seat that is not on the author's model.
    let swapWith = -1;
    active.forEach((p, i) => {
      if (i === seat || isCriticStance(p.stance) || p.model === args.authorModelId || args.isBlocked(p.model)) return;
      if (swapWith < 0 || (differsFromAuthor(p.model) && !differsFromAuthor(active[swapWith]!.model))) swapWith = i;
    });
    if (swapWith >= 0) {
      const to = active[swapWith]!.model;
      active[swapWith] = { ...active[swapWith]!, model: args.authorModelId };
      active[seat] = { ...active[seat]!, model: to };
      changes.push({ action: "swapped", stance, from: args.authorModelId, to });
      continue;
    }

    // 2 — an unused pool model under the S1d tier policy.
    const used = new Set(active.map((p) => p.model));
    const seated = new Set(active.flatMap((p) => (providerOf.has(p.model) ? [providerOf.get(p.model)] : [])));
    const tierRank = (tier?: string) => (tier === "balanced" ? 0 : tier === "fast" ? 1 : 2);
    const providerRank = (c: CouncilCandidate) =>
      !differsFromAuthor(c.model) ? 2 : c.provider !== undefined && !seated.has(c.provider) ? 0 : 1;
    const replacements = args.pool
      .filter(
        (c) =>
          c.model !== args.authorModelId &&
          c.model !== args.leaderModelId &&
          !used.has(c.model) &&
          !args.isBlocked(c.model) &&
          (c.tier !== "premium" || args.pinned.has(c.model)),
      )
      .sort((a, b) => providerRank(a) - providerRank(b) || tierRank(a.tier) - tierRank(b.tier));
    const next = replacements[0];
    if (next) {
      active[seat] = { ...active[seat]!, model: next.model };
      changes.push({ action: "replaced", stance, from: args.authorModelId, to: next.model });
      continue;
    }

    // 3 — nothing better exists; keep the seat and say so.
    criticIsAuthor = true;
  }

  return { active, ...(criticIsAuthor ? { criticIsAuthor: true as const } : {}), changes };
}

/**
 * Mirror a seat replacement on the S1d panel tier trace so the record names the
 * model that actually sat: a flagship member that was replaced moves to
 * `excludedFlagship` (with `replacedBy`), and a replacement that is itself a
 * pinned flagship is recorded as a user-pinned flagship member. Swaps need no
 * update (the panel's model set is unchanged). Returns the decision unchanged
 * when nothing about flagship models moved.
 */
export function reflectReplacementInTierDecision(
  decision: CouncilPanelTierDecision | undefined,
  changes: readonly CriticSeatChange[],
  /** Models seated after the changes: a replaced flagship still seated elsewhere stays a member. */
  seatedAfter: ReadonlySet<string>,
  pool: readonly CouncilCandidate[],
  pinned: ReadonlySet<string>,
  source: CouncilPanelTierDecision["source"],
): CouncilPanelTierDecision | undefined {
  const tierOf = new Map(pool.map((c) => [c.model, c.tier]));
  let next = decision && {
    ...decision,
    flagshipMembers: [...decision.flagshipMembers],
    excludedFlagship: [...decision.excludedFlagship],
  };
  for (const change of changes) {
    if (change.action !== "replaced") continue;
    if (!seatedAfter.has(change.from) && next?.flagshipMembers.some((m) => m.model === change.from)) {
      next = {
        ...next,
        flagshipMembers: next.flagshipMembers.filter((m) => m.model !== change.from),
        excludedFlagship: [...next.excludedFlagship, { model: change.from, replacedBy: change.to }],
      };
    }
    if (tierOf.get(change.to) === "premium" && pinned.has(change.to)) {
      next = next ?? { source, flagshipMembers: [], excludedFlagship: [] };
      next = { ...next, flagshipMembers: [...next.flagshipMembers, { model: change.to, basis: "user_pin" }] };
    }
  }
  return next;
}
