import { getCatalogCouncilRouting, getModelInfo, getTextModelsForProvider } from "../models/registry.js";
import { isCustomProvider } from "../providers/custom/config.js";
import { getConfiguredProviders, loadKeyForProvider } from "../providers/keychain.js";
import { detectProviderForModel } from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import { getRoutedModelByTier } from "../router/peak-hour.js";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { logger } from "../utils/logger.js";
import { getRoleModel, getRoleModels, isModelDisabled, isProviderDisabled, type ModelRole } from "../utils/settings.js";
import { resolveFlowPremiumModel } from "../workflow/model-tier.js";

const TIER_RANK: Record<string, number> = { fast: 1, balanced: 2, premium: 3 };

function tierOf(modelId: string): "fast" | "balanced" | "premium" | undefined {
  const info = getModelInfo(modelId);
  return info?.tier;
}

// ─── Cost-aware sub-task routing ────────────────────────────────────────────

/**
 * Council sub-tasks that can be downshifted to a cheaper tier.
 * Maps each task to the LOWEST tier acceptable for that work; the resolver
 * picks the highest-quality reachable model that is still ≤ this tier.
 *
 * Keep this table in one place — it's the policy. Anything not listed here
 * MUST keep using the leader model (final synthesis, debate planning).
 */
export type CouncilSubTask =
  | "research_need" // 1-line JSON classifier
  | "evaluate_round" // JSON criteria status; needs decent judgement
  | "round_summary" // summarize 6 exchanges
  | "clarify_questions" // generate 3-5 questions
  | "spec_synthesis" // merge Q&A into ClarifiedSpec
  | "readiness_judge" // self-judge whether clarification is sufficient to debate
  | "effort_estimate" // batch story-point estimation for BacklogItems (P6)
  | "sprint_goal" // batch sprint goal generation for SprintPlan (P7)
  | "reporter_qa" // free-form Q&A from Discord reporter (P8)
  | "maintain_design" // P15 Mode C — single LLM design plan for maintenance task
  | "maintain_review" // P15 Mode C — single LLM review agent after edit
  | "pr_body"; // P16 Mode C — generate PR body from diff + task context (fast tier)

/**
 * "leader" means NEVER downshift: the task runs on the leader model itself.
 *
 * The policy is the operator's, stated plainly: every JUDGEMENT, every act of
 * LEADING, and every act of PLANNING runs on the leader — because one wrong
 * decision at any of those points propagates through the whole run downstream,
 * and the few cents saved on the call that made it are irrelevant next to the
 * cost of the rounds, sprints and edits built on top of a wrong answer.
 *
 * "fast" is therefore reserved for work that DECIDES NOTHING: summarizing text
 * that has already been argued, answering an ad-hoc question, writing a PR body
 * from a diff that is already final. If a task can change what the run does
 * next, it is not on this list.
 *
 * Note on the word "premium": this pins the task to the LEADER model, not to a
 * hardcoded premium id. resolveLeaderModel already picks the highest-tier
 * leader-tagged model on the session provider, so on a provider that has one,
 * leader IS premium. Forcing an arbitrary *-pro id here would 401 for any user
 * without that entitlement — the exact failure the surrounding code stopped
 * auto-promoting to avoid. When the leader resolves below premium, that is an
 * entitlement/catalog fact the operator should see, not something to paper over
 * (see warnIfLeaderNotPremium below).
 */
const SUB_TASK_TIER: Record<CouncilSubTask, "fast" | "balanced" | "leader"> = {
  // ── Judgement / leading / planning — never downshifted ──────────────────
  evaluate_round: "leader", // grades the criteria and drives the next round
  readiness_judge: "leader", // decides whether the spec is fit to debate at all
  spec_synthesis: "leader", // produces the spec every later stage is built on
  clarify_questions: "leader", // shapes the whole interview
  sprint_goal: "leader", // planning
  effort_estimate: "leader", // planning — sizing drives what fits in a sprint
  maintain_design: "leader", // planning
  maintain_review: "leader", // a verdict on landed work
  research_need: "leader", // a routing decision: a wrong "no" starves the debate
  // ── Decides nothing — cheap is correct here ─────────────────────────────
  round_summary: "fast", // restates what was already argued
  reporter_qa: "fast", // ad-hoc Q&A, not part of the run's control flow
  pr_body: "fast", // prose over an already-final diff
};

/**
 * Say it out loud, once per (task, model), when a decision-grade call is about
 * to run on a leader that is not premium.
 *
 * The policy is "judgement runs premium", but this module must not invent a
 * premium model id to satisfy it — an id the user has no entitlement for 401s
 * on every call. So the honest failure mode is: run on the best leader the
 * provider actually offers, and make the shortfall VISIBLE. A silent downgrade
 * on a judgement call is the thing being fixed; replacing it with a silent
 * substitution would be the same defect wearing a different hat.
 */
const leaderTierWarned = new Set<string>();
function warnIfLeaderNotPremium(task: CouncilSubTask, leaderModelId: string): void {
  try {
    if (tierOf(leaderModelId) === "premium") return;
    const key = `${task}:${leaderModelId}`;
    if (leaderTierWarned.has(key)) return;
    leaderTierWarned.add(key);
    logger.warn(
      "orchestrator",
      `[council] decision-grade task "${task}" is running on ${leaderModelId}, which is not premium tier — ` +
        "the session provider offers no higher leader-tagged model. A wrong call here propagates downstream.",
      { task, leaderModelId, leaderTier: tierOf(leaderModelId) ?? "unknown" },
    );
  } catch (err) {
    // Never let a diagnostic break model selection.
    logger.debug("orchestrator", `[council] leader-tier warning failed: ${(err as Error)?.message}`, { error: err });
  }
}

/**
 * Pick a cheaper model for a council sub-task on the leader's provider,
 * with fallback to the leader model itself when no cheaper model is
 * reachable / cataloged.
 *
 * Hard rule (matches resolveLeaderModelDetailed): never cross providers.
 * The leader's provider already has a key loaded, so this is zero-cost
 * to reach.
 *
 * Returns the leader model unchanged when:
 *   - cost-aware mode is disabled
 *   - leader is already at or below the target tier
 *   - no cataloged model on the leader's provider matches the target tier
 */
export function pickCouncilTaskModel(task: CouncilSubTask, leaderModelId: string, costAware: boolean): string {
  // Cost-aware downshifting exists to save money. `/ideal` has no spend limit
  // (user decision), so inside an `/ideal` run every sub-task runs on the leader.
  // A standalone `/council` keeps the user's `councilCostAware` setting.
  if (!costAware || isIdealRunUnlimited()) return leaderModelId;

  const targetTier = SUB_TASK_TIER[task];

  // Judgement / leading / planning: pinned to the leader, cost-aware or not.
  // Returning BEFORE the tier comparison is the point — the comparison is what
  // used to downshift a premium leader to balanced for exactly these calls.
  if (targetTier === "leader") {
    warnIfLeaderNotPremium(task, leaderModelId);
    return leaderModelId;
  }
  const leaderTier = tierOf(leaderModelId);

  // Already at or below target — no benefit from switching.
  if (leaderTier && TIER_RANK[leaderTier] <= TIER_RANK[targetTier]) {
    return leaderModelId;
  }

  let leaderProvider: string;
  try {
    leaderProvider = detectProviderForModel(leaderModelId);
  } catch {
    return leaderModelId;
  }
  const candidate = getRoutedModelByTier(targetTier, leaderProvider);

  // Only accept a candidate that's on the same provider as the leader.
  // getModelByTier may fall back to "any provider" — reject that to avoid
  // billing surprises and silent key-misses.
  if (candidate && candidate.provider === leaderProvider) {
    return candidate.id;
  }
  return leaderModelId;
}

export interface LeaderResolution {
  modelId: string;
  /** Set when configured leader was auto-promoted to a higher tier. */
  promotedFrom?: { modelId: string; tier?: string };
  /** Set when no configured leader existed and one was picked by tier. */
  defaulted?: boolean;
}

/**
 * Resolve the leader model with quality-aware promotion.
 *
 * Hard rule: stay within the SESSION model's provider — don't switch providers
 * (different billing, surprise cost). We only upgrade tier within the same
 * provider that the user is already running.
 *
 * Priority:
 *   1. Find the highest-tier reachable model from the session provider's
 *      catalog (registry + any configured role-models on that provider).
 *   2. If a configured `roleModels.leader` exists AND is on the session
 *      provider, use it unless a strictly higher-tier model exists on the
 *      same provider — then auto-promote with a note.
 *   3. If configured leader is on a DIFFERENT provider, ignore it and pick
 *      from the session provider.
 *   4. Fall back to the session model itself.
 */
/**
 * A provider is reachable when it has an API key OR a stored OAuth token.
 * `loadKeyForProvider` only knows API keys (it throws for OAuth-only
 * providers), so without the OAuth fallback an OAuth-authed provider — e.g.
 * grok via xAI OAuth, or OpenAI/Google OAuth without an API key — was wrongly
 * treated as unreachable, making council bail "No reachable provider" even
 * though the model answers fine. VERIFY F15.
 */
async function isProviderReachable(provider: ProviderId): Promise<boolean> {
  // A custom provider is not in getConfiguredProviders() (official providers only): it is
  // reachable exactly when its own key resolves. This keeps a model the user pinned in roleModels.
  if (isCustomProvider(provider)) {
    try {
      await loadKeyForProvider(provider);
      return true;
    } catch (err) {
      logger.debug("orchestrator", "custom provider unreachable: no key", {
        provider,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }
  // getConfiguredProviders() is the authoritative cred check — it unifies API
  // keys (keychain/env/settings) AND stored OAuth tokens across every provider
  // in the OAuth registry. The old loadKeyForProvider-only check saw API keys
  // but not OAuth, so an OAuth-only provider (e.g. grok via xAI OAuth) was
  // wrongly unreachable and council bailed "No reachable provider". VERIFY F15.
  const configured = await getConfiguredProviders();
  return configured.includes(provider);
}

/** Plan-council leader — always premium-tier within session provider (telemetry: plan-council). */
export async function resolvePlanCouncilLeader(sessionModelId: string): Promise<LeaderResolution> {
  const sessionProviderId = detectProviderForModel(sessionModelId);
  const sessionDisabled = isProviderDisabled(sessionProviderId as ProviderId);
  const sessionReachable = !sessionDisabled && (await isProviderReachable(sessionProviderId));
  if (!sessionReachable) {
    return { modelId: getRoleModel("leader") ?? sessionModelId };
  }

  const catalogLeader = pickCatalogLeader(sessionProviderId);
  if (catalogLeader) {
    return { modelId: catalogLeader.id };
  }

  const premiumId = resolveFlowPremiumModel(sessionModelId);
  const sessionTier = tierOf(sessionModelId);
  const premiumTier = tierOf(premiumId);
  if (premiumId !== sessionModelId && premiumTier && sessionTier && TIER_RANK[premiumTier] > TIER_RANK[sessionTier]) {
    return { modelId: premiumId, promotedFrom: { modelId: sessionModelId, tier: sessionTier } };
  }
  if (premiumId !== sessionModelId) {
    return { modelId: premiumId, defaulted: true };
  }
  return { modelId: sessionModelId, defaulted: true };
}

/**
 * Pick the leader among the catalog models a provider tags `role: "leader"`.
 *
 * `.find()` was used here and returned the FIRST tagged model in catalog file
 * order, then returned early — skipping the tier ranking below it entirely. That
 * is fine while exactly one model carries the tag, which is what the original
 * comment assumed ("a catalog model with leader role"). It is wrong the moment a
 * provider tags several: the tag stops identifying anyone and catalog line order
 * silently decides who leads.
 *
 * Measured 2026-09-09 on the model catalog API: stepfun tags all three of step-3.5-flash,
 * step-3.5-flash-2603 and step-3.7-flash as leader, so a live session ran with
 * leader step-3.5-flash (balanced) while step-3.7-flash (premium) sat unused. zai
 * has the same shape (glm-4.7 balanced picked over glm-5.2 premium). opencode-go
 * and anthropic happen to list their premium model first, so they were correct by
 * accident.
 *
 * Highest tier wins; catalog order breaks a tie, so a single-tagged provider and
 * an all-same-tier provider both behave exactly as before.
 *
 * Shared by both resolvers deliberately — the sync wrapper and the async detailed
 * form had this logic duplicated, which is how they would drift apart again.
 */
function pickCatalogLeader(providerId: string): { id: string } | undefined {
  let best: { id: string; rank: number } | undefined;
  for (const m of getTextModelsForProvider(providerId)) {
    if (!m.roles?.includes("leader")) continue;
    const rank = m.tier ? (TIER_RANK[m.tier] ?? 0) : 0;
    if (!best || rank > best.rank) best = { id: m.id, rank };
  }
  return best ? { id: best.id } : undefined;
}
export async function resolveLeaderModelDetailed(sessionModelId: string): Promise<LeaderResolution> {
  const sessionProviderId = detectProviderForModel(sessionModelId);
  const configured = getRoleModel("leader");
  const configuredProvider = configured ? detectProviderForModel(configured) : undefined;
  const configuredTier = configured ? tierOf(configured) : undefined;

  const sessionDisabled = isProviderDisabled(sessionProviderId as ProviderId);
  const sessionReachable = !sessionDisabled && (await isProviderReachable(sessionProviderId));
  if (!sessionReachable) {
    return { modelId: configured ?? sessionModelId };
  }

  // 1. If not manually configured, and session provider has a catalog model with "leader" role, use it!
  if (!configured) {
    const catalogLeader = pickCatalogLeader(sessionProviderId);
    if (catalogLeader) {
      return { modelId: catalogLeader.id };
    }
  }

  // Build candidate set ON THE SESSION PROVIDER ONLY.
  const candidates = new Map<string, "fast" | "balanced" | "premium">();
  for (const m of getTextModelsForProvider(sessionProviderId)) {
    if (m.tier) candidates.set(m.id, m.tier);
  }
  // Include any configured role-models that happen to be on session provider.
  for (const id of Object.values(getRoleModels())) {
    if (!id || isModelDisabled(id)) continue;
    if (detectProviderForModel(id) !== sessionProviderId) continue;
    const t = tierOf(id);
    if (t) candidates.set(id, t);
  }
  const sessionTier = tierOf(sessionModelId);
  if (sessionTier) candidates.set(sessionModelId, sessionTier);

  let best: { id: string; tier: "fast" | "balanced" | "premium" } | undefined;
  for (const [id, tier] of candidates) {
    if (!best || TIER_RANK[tier] > TIER_RANK[best.tier]) {
      best = { id, tier };
    }
  }

  // Configured leader on the same provider → respect it unless we can promote.
  if (configured && configuredProvider === sessionProviderId) {
    if (!best || !configuredTier || TIER_RANK[best.tier] <= TIER_RANK[configuredTier]) {
      return { modelId: configured };
    }
    return {
      modelId: best.id,
      promotedFrom: { modelId: configured, tier: configuredTier },
    };
  }

  // Configured leader on different provider — ignore and pick from session provider.
  if (configured && configuredProvider !== sessionProviderId && best) {
    return {
      modelId: best.id,
      promotedFrom: { modelId: configured, tier: configuredTier },
    };
  }

  // Fallback: no configured leader AND the provider tags no model with the
  // "leader" role. Promoting the leader to the provider's highest tier IS the
  // intended design, but only when there's an EXPLICIT signal for it — a catalog
  // model tagged role:"leader" (handled at the top of this function) or a
  // configured roleModels.leader (promoted up to the best tier above). With
  // neither signal we do NOT guess a top-tier model here: an arbitrary *-pro the
  // key isn't entitled to would 401 on every leader call. So we keep the session
  // model itself.
  return { modelId: sessionModelId, defaulted: true };
}

/** Back-compat sync wrapper. Returns the modelId only; no reachability check. */
export function resolveLeaderModel(sessionModelId: string): string {
  const configured = getRoleModel("leader");
  if (configured) return configured;
  const sessionProviderId = detectProviderForModel(sessionModelId);
  const catalogLeader = pickCatalogLeader(sessionProviderId);
  if (catalogLeader) return catalogLeader.id;
  // See resolveLeaderModelDetailed for why we no longer silently upgrade to
  // the premium tier on the session provider (user may not have access).
  return sessionModelId;
}

export function hasMultiProviderConfig(roleModels: Partial<Record<ModelRole, string>>): boolean {
  const providers = new Set<string>();
  for (const modelId of Object.values(roleModels)) {
    if (modelId) providers.add(detectProviderForModel(modelId));
  }
  return providers.size >= 2;
}

/**
 * Count debate roles available for auto-council gating.
 * Uses explicit roleModels when ≥2 configured; otherwise catalog council slots.
 */
export function getEffectiveCouncilRoleCount(): number {
  const explicit = Object.values(getRoleModels()).filter(Boolean).length;
  if (explicit >= 2) return explicit;
  const catalog = getCatalogCouncilRouting();
  if (catalog?.participants?.length && catalog.participants.length >= 2) {
    return catalog.participants.length;
  }
  return explicit;
}

async function resolveCatalogCouncilParticipants(): Promise<Array<{ role: ModelRole; model: string }>> {
  const config = getCatalogCouncilRouting();
  if (!config?.participants?.length) return [];

  const candidates: Array<{ role: ModelRole; model: string }> = [];
  const usedModels = new Set<string>();

  for (const slot of config.participants) {
    const role = slot.role;
    const provider = slot.provider as ProviderId;
    if (isProviderDisabled(provider)) continue;
    if (!(await isProviderReachable(provider))) continue;

    let modelId: string | undefined;
    if (slot.model_id) {
      const info = getModelInfo(slot.model_id);
      if (info?.provider === provider) modelId = slot.model_id;
    }
    if (!modelId && slot.tier) {
      const m = getRoutedModelByTier(slot.tier, provider);
      if (m?.provider === provider) modelId = m.id;
    }
    if (!modelId) {
      const models = getTextModelsForProvider(provider);
      const routable = models.find((m) => m.tierRouting !== false);
      modelId = routable?.id ?? models[0]?.id;
    }
    if (!modelId || usedModels.has(modelId)) continue;

    candidates.push({ role, model: modelId });
    usedModels.add(modelId);
  }

  return candidates.length >= 2 ? candidates : [];
}

export async function resolveParticipants(
  sessionModelId: string,
  preferMultiProvider: boolean,
): Promise<Array<{ role: ModelRole; model: string }>> {
  const ALL_ROLES: ModelRole[] = ["implement", "verify", "research"];
  const candidates: Array<{ role: ModelRole; model: string }> = [];
  const configuredRoleModels = getRoleModels();
  const hasExplicit = hasMultiProviderConfig(configuredRoleModels);

  if (hasExplicit && preferMultiProvider) {
    for (const role of ALL_ROLES) {
      const modelId = getRoleModel(role);
      if (!modelId) continue;
      const provider = detectProviderForModel(modelId);
      if (isProviderDisabled(provider as ProviderId)) continue;
      const canReach = await isProviderReachable(provider);
      if (canReach) candidates.push({ role, model: modelId });
    }
    if (candidates.length >= 2) return candidates;
  }

  // Catalog-defined multi-provider lineup (default for deepseek+zai+opencode-go+xai stack).
  if (preferMultiProvider) {
    const catalogCandidates = await resolveCatalogCouncilParticipants();
    if (catalogCandidates.length >= 2) return catalogCandidates;
  }

  const mainProviderId = detectProviderForModel(sessionModelId);
  // Skip same-provider resolution if the provider is disabled
  if (!isProviderDisabled(mainProviderId as ProviderId)) {
    const sameCandidates = await resolveSameProviderCandidates(mainProviderId, sessionModelId, ALL_ROLES);
    if (sameCandidates.length >= 2) return sameCandidates;
  }

  const providerDisabled = isProviderDisabled(detectProviderForModel(sessionModelId) as ProviderId);
  const canReach = !providerDisabled && (await isProviderReachable(detectProviderForModel(sessionModelId)));
  if (canReach) {
    return ALL_ROLES.map((role) => ({ role, model: sessionModelId }));
  }

  return [];
}

/** A model the leader may pick for a task-aware debate panel (U3). */
export interface CouncilCandidate {
  model: string;
  tier?: string;
  provider?: string;
  roles?: string[];
  description: string;
  /** S1d — catalog USD per 1M input/output tokens, shown to the leader at panel selection. */
  inputPrice?: number;
  outputPrice?: number;
}

/**
 * Build the pool of models the leader may choose from when assembling a
 * task-aware panel (U3). Seeded with the default roster (guaranteed reachable),
 * then expanded with other reachable, routable models on the same providers.
 * Capped so the selection prompt stays bounded. Never throws — a provider probe
 * failure simply yields a smaller pool, and the caller falls back to the roster.
 */
export async function buildCouncilCandidatePool(
  defaultRoster: Array<{ role: ModelRole; model: string }>,
): Promise<CouncilCandidate[]> {
  const byId = new Map<string, CouncilCandidate>();
  const add = (modelId: string) => {
    if (!modelId || byId.has(modelId)) return;
    const info = getModelInfo(modelId);
    byId.set(modelId, {
      model: modelId,
      tier: info?.tier,
      provider: info?.provider ?? detectProviderForModel(modelId),
      roles: info?.roles,
      description: info?.description ?? "",
      inputPrice: info?.inputPrice,
      outputPrice: info?.outputPrice,
    });
  };
  for (const r of defaultRoster) add(r.model);

  const providers = new Set<ProviderId>();
  for (const r of defaultRoster) providers.add(detectProviderForModel(r.model) as ProviderId);
  for (const provider of providers) {
    if (byId.size >= 8) break;
    if (isProviderDisabled(provider)) continue;
    if (!(await isProviderReachable(provider))) continue;
    for (const m of getTextModelsForProvider(provider)) {
      if (m.tierRouting === false) continue;
      add(m.id);
      if (byId.size >= 8) break;
    }
  }
  return [...byId.values()];
}

async function resolveSameProviderCandidates(
  providerId: ProviderId,
  sessionModelId: string,
  roles: ModelRole[],
): Promise<Array<{ role: ModelRole; model: string }>> {
  if (isProviderDisabled(providerId)) return [];
  const canReach = await isProviderReachable(providerId);
  if (!canReach) return [];

  const providerModels = getTextModelsForProvider(providerId);
  if (providerModels.length === 0) {
    return roles.map((role) => ({ role, model: sessionModelId }));
  }

  const tierPreference: Record<string, Array<"fast" | "balanced" | "premium">> = {
    implement: ["balanced", "premium", "fast"],
    verify: ["premium", "balanced", "fast"],
    research: ["fast", "balanced", "premium"],
  };

  const usedModels = new Set<string>();
  const candidates: Array<{ role: ModelRole; model: string }> = [];

  for (const role of roles) {
    let picked = providerModels.find((m) => m.roles?.includes(role) && !usedModels.has(m.id));
    if (!picked) {
      const prefs = tierPreference[role] ?? ["balanced", "fast", "premium"];
      picked = providerModels.find((m) => prefs.some((t) => m.tier === t) && !usedModels.has(m.id));
    }
    if (!picked) picked = providerModels.find((m) => !usedModels.has(m.id));
    if (!picked) picked = providerModels[0];

    candidates.push({ role, model: picked.id });
    usedModels.add(picked.id);
  }

  return candidates;
}
