/**
 * src/council/panel-select.ts
 *
 * U3 — task-aware debate panel selection. Instead of a fixed capability roster
 * (resolveParticipants picks by tier, blind to the prompt), the leader reads the
 * task and CHOOSES which reachable models should debate it. Fail-open: any parse
 * / provider failure returns null and the caller keeps the default roster. The
 * internal implement/verify/research routing slots are assigned here purely for
 * downstream compatibility — they are never surfaced to the user (the UI shows
 * the task-adaptive persona / model, per U1.1).
 */

import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { getRoleModels, isModelDisabled, type ModelRole } from "../utils/settings.js";
import { joinCouncilSystem, renderCouncilBriefHead } from "./council-brief.js";
import { reportDegraded } from "./degraded.js";
import type { CouncilCandidate } from "./leader.js";
import { tracedGenerate } from "./llm.js";
import type { CouncilDegradedSink, CouncilLLM, CouncilPanelTierDecision } from "./types.js";

const ALL_ROLES: ModelRole[] = ["implement", "verify", "research"];

const SELECT_SYSTEM =
  "You are the council leader assembling a debate panel for a specific task. From the AVAILABLE MODELS, " +
  "pick the 2-4 that will produce the most rigorous, diverse debate for THIS task — prefer provider and " +
  "tier diversity, and match model strengths to what the task actually needs (e.g. a decision/analysis task " +
  "wants strong reasoners; a build task wants a coding-capable model plus a critical reviewer). " +
  'Return ONLY JSON: {"members":[{"model":"<exact id from the list>","why":"<short reason>"}]}. ' +
  "Use exact model ids from the list; never invent an id. " +
  // S1d — appended, not reworded: members are billed per call and the leader
  // already runs on its own model, so the panel defaults to balanced/fast.
  "Each model shows its catalog tier and price. Members are paid on every turn and you (the leader) already " +
  "judge every round, so default to balanced/fast-tier members. Pick a premium (flagship) member only when this " +
  'task genuinely needs it, and then add "flagshipReason":"<why this task needs a flagship member>" to that ' +
  "member's entry — a premium pick without a flagshipReason is replaced by a cheaper model.";

/**
 * S1d — member tier policy. A flagship (catalog tier "premium") member stays
 * only when the user pinned it (`pinned`, from roleModels), the leader gave a
 * non-empty `flagshipReason` for it, or the pool has no cheaper model to keep
 * the panel at two members. Any other flagship member is replaced, in its
 * routing slot, by an unpicked non-premium model — from the excluded member's
 * own provider first, then a provider not yet on the panel, then any; within
 * that, balanced before fast before untiered — and with no replacement left
 * it is dropped. Catalog-driven: tier comes from the pool
 * (`buildCouncilCandidatePool` reads the catalog); an untiered model is never
 * treated as flagship. `decision` is undefined when no flagship was involved.
 */
export function enforceMemberTierPolicy(
  roster: ReadonlyArray<{ role: ModelRole; model: string }>,
  pool: readonly CouncilCandidate[],
  opts: {
    pinned: ReadonlySet<string>;
    source: CouncilPanelTierDecision["source"];
    /** model id to the leader's `flagshipReason` from the panel selection output. */
    leaderReasons?: ReadonlyMap<string, string>;
  },
): { roster: Array<{ role: ModelRole; model: string }>; decision?: CouncilPanelTierDecision } {
  const tierOf = new Map(pool.map((c) => [c.model, c.tier]));
  const isFlagship = (model: string) => tierOf.get(model) === "premium";
  const flagshipMembers: CouncilPanelTierDecision["flagshipMembers"] = [];
  const excludedIdx: number[] = [];
  roster.forEach((r, i) => {
    if (!isFlagship(r.model)) return;
    if (opts.pinned.has(r.model)) {
      flagshipMembers.push({ model: r.model, basis: "user_pin" });
      return;
    }
    const reason = opts.leaderReasons?.get(r.model)?.trim();
    if (reason) {
      flagshipMembers.push({ model: r.model, basis: "leader_reason", reason });
      return;
    }
    excludedIdx.push(i);
  });
  if (excludedIdx.length === 0) {
    return {
      roster: roster.map((r) => ({ ...r })),
      decision: flagshipMembers.length > 0 ? { source: opts.source, flagshipMembers, excludedFlagship: [] } : undefined,
    };
  }

  const tierRank = (tier?: string) => (tier === "balanced" ? 0 : tier === "fast" ? 1 : 2);
  const providerOf = new Map(pool.map((c) => [c.model, c.provider]));
  const used = new Set(roster.map((r) => r.model));
  const replacements = pool.filter((c) => !used.has(c.model) && c.tier !== "premium");

  const slots: Array<{ role: ModelRole; model: string } | null> = roster.map((r) => ({ ...r }));
  for (const idx of excludedIdx) slots[idx] = null;
  const replacedBy = new Map<number, string>();
  for (const idx of excludedIdx) {
    // Fix round 1, I4 — keep the leader's provider diversity: the excluded
    // member's own provider first, then a provider not yet seated, then any;
    // balanced before fast before untiered, pool order last.
    const ownProvider = providerOf.get(roster[idx]!.model);
    const seated = new Set(slots.flatMap((r) => (r ? [providerOf.get(r.model)] : [])));
    const providerRank = (c: CouncilCandidate) =>
      ownProvider !== undefined && c.provider === ownProvider
        ? 0
        : c.provider !== undefined && !seated.has(c.provider)
          ? 1
          : 2;
    let best = -1;
    for (let i = 0; i < replacements.length; i++) {
      if (best < 0) {
        best = i;
        continue;
      }
      const a = replacements[i]!;
      const b = replacements[best]!;
      if (
        providerRank(a) - providerRank(b) < 0 ||
        (providerRank(a) === providerRank(b) && tierRank(a.tier) < tierRank(b.tier))
      ) {
        best = i;
      }
    }
    if (best >= 0) {
      const [next] = replacements.splice(best, 1);
      slots[idx] = { role: roster[idx]!.role, model: next!.model };
      replacedBy.set(idx, next!.model);
    }
  }
  // Keep the panel runnable: re-admit dropped flagships (pick order) up to two members.
  const readmitted = new Set<number>();
  for (const idx of excludedIdx) {
    if (slots.filter((r) => r !== null).length >= 2) break;
    if (slots[idx] !== null) continue;
    slots[idx] = { ...roster[idx]! };
    readmitted.add(idx);
    flagshipMembers.push({ model: roster[idx]!.model, basis: "no_cheaper_candidate" });
  }
  const excludedFlagship: CouncilPanelTierDecision["excludedFlagship"] = excludedIdx
    .filter((idx) => !readmitted.has(idx))
    .map((idx) => {
      const by = replacedBy.get(idx);
      return by ? { model: roster[idx]!.model, replacedBy: by } : { model: roster[idx]!.model };
    });
  return {
    roster: slots.filter((r): r is { role: ModelRole; model: string } => r !== null),
    decision: { source: opts.source, flagshipMembers, excludedFlagship },
  };
}

/**
 * S1d — member models the user pinned: the roleModels implement / verify /
 * research values. A pinned flagship member is kept by enforceMemberTierPolicy.
 */
export function pinnedMemberModels(): Set<string> {
  const roleModels = getRoleModels();
  return new Set(
    (["implement", "verify", "research"] as const)
      .map((role) => roleModels[role])
      .filter((m): m is string => typeof m === "string" && m.length > 0 && !isModelDisabled(m)),
  );
}

/** USD per 1M tokens as " $in/$out per 1M tokens", or "" when the catalog has no price. */
function priceLabel(c: CouncilCandidate): string {
  if (typeof c.inputPrice !== "number" || typeof c.outputPrice !== "number") return "";
  if (!Number.isFinite(c.inputPrice) || !Number.isFinite(c.outputPrice)) return "";
  return ` $${c.inputPrice}/$${c.outputPrice} per 1M tokens`;
}

/**
 * Ask the leader to select a task-appropriate debate panel from `pool`.
 * Returns a roster (models mapped onto internal routing roles) or null when the
 * leader is unavailable / returns an unusable selection — the caller then keeps
 * its default roster.
 */
export async function* selectTaskAwarePanel(opts: {
  topic: string;
  pool: CouncilCandidate[];
  leaderModelId: string;
  llm: CouncilLLM;
  /** F3 — one `panel_select` entry per branch that keeps the default roster after a leader call. */
  onDegraded?: CouncilDegradedSink;
  /** S1d — member models the user pinned (roleModels); a pinned flagship is kept as-is. */
  pinnedModels?: ReadonlySet<string>;
  /** S1d — receives the tier decision when a flagship model was involved, for the council trace. */
  onTierDecision?: (decision: CouncilPanelTierDecision) => void;
}): AsyncGenerator<StreamChunk, Array<{ role: ModelRole; model: string }> | null, unknown> {
  const { topic, pool, leaderModelId, llm, onDegraded } = opts;
  if (pool.length < 2) return null;

  const poolList = pool
    .map(
      (c) =>
        `- ${c.model}${c.tier ? ` [${c.tier}]` : ""}${c.provider ? ` (${c.provider})` : ""}${priceLabel(c)}: ${c.description.slice(0, 120)}`,
    )
    .join("\n");
  // R1 — the task is the first system message, as the head of the council's
  // shared brief (council-brief.ts); SELECT_SYSTEM is the second. This is the
  // leader's first call and the spec does not exist yet, but when the problem
  // statement is the topic (skip-clarification, e.g. a plan review) this first
  // message is a byte prefix of the next leader call's first message.
  const system = joinCouncilSystem(renderCouncilBriefHead(topic), SELECT_SYSTEM);
  const prompt = `## Available models\n${poolList}\n\nSelect the 2-4 models best suited to debate this task.`;

  let raw: string;
  try {
    raw = yield* tracedGenerate(llm, {
      phase: "panel_select",
      label: "Leader selecting debate panel",
      modelId: leaderModelId,
      system,
      prompt,
      maxTokens: 512,
    });
  } catch (err) {
    const { message, ...fields } = describeError(err);
    // Fail-open: caller keeps its default roster. Log so a provider outage on
    // the leader model is diagnosable instead of silently degrading panel
    // selection to the prompt-blind roster. (No-Silent-Catch.)
    console.error(`[council/panel-select] leader panel selection call failed, keeping default roster: ${message}`, {
      leaderModelId,
      poolSize: pool.length,
      ...fields,
    });
    reportDegraded(onDegraded, "panel_select", err);
    return null;
  }

  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    console.error("[council/panel-select] leader returned no JSON object, keeping default roster", {
      leaderModelId,
      rawHead: raw.slice(0, 200),
    });
    reportDegraded(onDegraded, "panel_select", new Error("leader returned no JSON object; kept the default roster"));
    return null;
  }
  let parsed: { members?: Array<{ model?: unknown; flagshipReason?: unknown }> };
  try {
    parsed = JSON.parse(match[0]) as { members?: Array<{ model?: unknown; flagshipReason?: unknown }> };
  } catch (err) {
    console.error(
      `[council/panel-select] leader selection JSON parse failed, keeping default roster: ${err instanceof Error ? err.message : String(err)}`,
      { leaderModelId, rawHead: match[0].slice(0, 200) },
    );
    reportDegraded(onDegraded, "panel_select", err);
    return null;
  }

  const valid = new Set(pool.map((c) => c.model));
  const picked: string[] = [];
  const leaderReasons = new Map<string, string>();
  for (const m of parsed.members ?? []) {
    const id = typeof m?.model === "string" ? m.model.trim() : "";
    if (id && valid.has(id) && !picked.includes(id)) {
      picked.push(id);
      if (typeof m.flagshipReason === "string" && m.flagshipReason.trim()) {
        leaderReasons.set(id, m.flagshipReason.trim());
      }
    }
    if (picked.length >= 4) break;
  }
  if (picked.length < 2) {
    // Same fallback as the branches above (default roster), previously silent.
    const reason = `leader selected ${picked.length} valid model id(s) from a pool of ${pool.length}; kept the default roster`;
    console.error(`[council/panel-select] ${reason}`, { leaderModelId, rawHead: match[0].slice(0, 200) });
    reportDegraded(onDegraded, "panel_select", new Error(reason));
    return null;
  }

  // Roles are internal cost-tier routing slots (hidden from UI); assign cyclically.
  const selected = picked.map((model, i) => ({ role: ALL_ROLES[i % ALL_ROLES.length], model }));
  // S1d — members default to balanced/fast; a flagship needs a pin or a stated reason.
  const { roster, decision } = enforceMemberTierPolicy(selected, pool, {
    pinned: opts.pinnedModels ?? new Set<string>(),
    source: "leader_selection",
    leaderReasons,
  });
  if (decision) {
    logger.info("orchestrator", "[council/panel-select] member tier policy applied", { leaderModelId, ...decision });
    opts.onTierDecision?.(decision);
  }
  return roster;
}
