import { hasTavilyKey } from "../mcp/mcp-keychain.js";
import { getModelInfo, getWebResearchModel } from "../models/registry.js";
import { detectProviderForModel } from "../providers/runtime.js";
import { describeError } from "../utils/describe-error.js";
import { getIsolatedTaskDeadlineMs, withDeadlineRace } from "../utils/llm-deadline.js";
import { logger } from "../utils/logger.js";
import type { ToolBudget } from "./debate-budget.js";
import { debateAllowsTools, MAX_EMPTY_WITH_TOOLS } from "./debate-budget.js";
import { logCouncilInteraction } from "./interaction-sink.js";
import { buildResearchSourcePreference } from "./research-mode.js";
import type { CouncilCallUsage, CouncilLLM, IsolatedTaskRunner } from "./types.js";

/**
 * Wraps a single llm.debate() call with one retry attempt on truly-empty
 * output (or transient provider exception). Session cd238632c2bf showed ~50%
 * turn-skip rate because the provider intermittently returned "" mid-debate
 * under load — a single retry with the same prompt recovers most of these
 * cases without inflating cost or context.
 *
 * Only EMPTY responses trigger retry — short-but-non-empty (e.g., a one-line
 * agreement) is valid content. Returns failureReason (instead of throwing)
 * when both attempts fail so the downstream renderer can surface *why* a turn
 * was skipped. The outer try/catch in the pair runner still catches anything
 * that escapes this helper.
 */
/**
 * Retry wrapper for opening statements. `llm.generate` has no built-in retry,
 * so a single timeout/error during the opening phase permanently removes that
 * stance from `active[]` and disables it for every subsequent round. We retry
 * up to MAX_OPENING_ATTEMPTS with linear backoff before giving up.
 */
export const MAX_OPENING_ATTEMPTS = 3;
/**
 * Backoff between opening attempts. The original 1s/2s linear ramp spent its
 * whole budget (3s of waiting) INSIDE a single transient network fault: session
 * e74e820c6417 burned all 3 attempts on both participants against the same
 * socket-teardown window and lost the entire debate. Jittered 2s/6s spreads the
 * attempts across ~8s and de-synchronises participants that would otherwise
 * retry in lockstep (they open in parallel, so identical backoff means every
 * speaker hits the provider at the same instant).
 */
const OPENING_BACKOFF_MS = [2_000, 6_000];
function openingBackoffMs(attempt: number): number {
  const base = OPENING_BACKOFF_MS[attempt - 1] ?? OPENING_BACKOFF_MS[OPENING_BACKOFF_MS.length - 1]!;
  return base + Math.floor(Math.random() * 750);
}

export async function openingWithRetry(
  llm: CouncilLLM,
  model: string,
  system: string,
  prompt: string,
  /** Fires per BILLED attempt so a retried opening is costed in full, not once. */
  onUsage?: (usage: CouncilCallUsage, modelUsed: string) => void,
  /** Council runId — lets a total opening failure leave a durable forensic row. */
  runId?: string,
): Promise<{ text: string; attempts: number; error?: string }> {
  let lastError: string | undefined;
  for (let attempt = 1; attempt <= MAX_OPENING_ATTEMPTS; attempt++) {
    try {
      const text = await llm.generate(model, system, prompt, undefined, (usage) => onUsage?.(usage, model));
      if (text && text.trim().length > 0) {
        return { text, attempts: attempt };
      }
      lastError = "empty completion";
    } catch (err) {
      lastError = describeError(err).message;
    }
    if (attempt < MAX_OPENING_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, openingBackoffMs(attempt)));
    }
  }
  // Durable failure record. Before this, the ONLY trace of a dead opening was an
  // ephemeral `[Error: …]` council_message in the transcript — `writeDebugRecord`
  // is gated behind MUONROI_COUNCIL_DEBUG_LOG (off by default), so diagnosing
  // e74e820c6417 required re-running the provider by hand to recover the error
  // string. logInteraction is fail-open.
  logCouncilInteraction(runId, "council", {
    eventSubtype: "opening_failed",
    data: { model, attempts: MAX_OPENING_ATTEMPTS, error: lastError ?? "unknown" },
  });
  return { text: "", attempts: MAX_OPENING_ATTEMPTS, error: lastError };
}

/**
 * Pick a debate fallback model on a DIFFERENT provider than `failedModel`.
 *
 * When a participant's model fails BOTH same-model attempts (e.g. opencode-go
 * proxy overload "Upstream request failed", or a param-reject that survives the
 * adapter-level degrade), retrying the same endpoint just fails again — live
 * session renders showed the same speaker dropped 3× in a row, silently
 * shrinking the debate. Falling back to any pooled council model on another
 * provider keeps that voice in the discussion. Returns undefined when every
 * pooled model resolves to the same provider (nothing to fall back to).
 */
function pickDebateFallbackModel(failedModel: string, pool: string[], llm?: CouncilLLM): string | undefined {
  let failedProvider: string | undefined;
  try {
    failedProvider = detectProviderForModel(failedModel);
  } catch (err) {
    // Expected for ids with no catalog row or provider prefix: any resolvable
    // candidate then counts as a different provider. Logged at debug only.
    logger.debug("orchestrator", "[council] debate fallback: failed model's provider unresolvable", {
      model: failedModel,
      error: describeError(err).message,
    });
    failedProvider = undefined;
  }
  for (const candidate of pool) {
    if (candidate === failedModel) continue;
    // Fix 2 — don't pick a candidate that already failed non-retryably
    // (401/403 + SDK isRetryable:false) earlier in this session; it would
    // just burn the same rejected call again instead of recovering the turn.
    if (llm?.isModelBlocked?.(candidate)) continue;
    let candidateProvider: string | undefined;
    try {
      candidateProvider = detectProviderForModel(candidate);
    } catch (err) {
      // An unresolvable candidate cannot be shown to be on another provider; skip it.
      logger.debug("orchestrator", "[council] debate fallback: candidate provider unresolvable, skipped", {
        model: candidate,
        error: describeError(err).message,
      });
      continue;
    }
    if (candidateProvider && candidateProvider !== failedProvider) return candidate;
  }
  return undefined;
}

/**
 * Web-capability policy applied to the council debate's OWN research phase
 * (owner's Part E rule, documented at clarifier.ts:278-284 and mirrored there
 * at clarifier.ts:315-325 — this follows that site's exact decision order).
 * Loop-driver.ts:606-641 applies the same rule to the product-loop Researcher
 * stance. Before this, `researchWithFallback` had zero concept of web
 * capability: it ran `llm.research(primaryModel, …)` on whatever model the
 * caller passed, and its only recovery — {@link pickDebateFallbackModel} —
 * swaps PROVIDER on a crash, not web capability on a text-only model.
 * Session 947db934b573 researched on `opencode/glm-5.2` (native-web) only by
 * coincidence of panel composition; a panel that seated a text-only model
 * would have researched blind with no warning.
 *
 * Order (mirrors clarifier.ts, NOT loop-driver.ts's "keep current if it
 * already qualifies" optimization — see debate-research-web-report.md for
 * why the two source sites disagree on that point): (1) the first reachable,
 * non-blocked native-web model in catalog order — even when `candidateModel`
 * itself already qualifies, so the choice is deterministic and catalog-driven
 * like clarifier.ts, not "sticky" like loop-driver.ts; (2) Tavily, if
 * configured — `candidateModel` is kept, its builtin web tools + the Tavily
 * key do the work; (3) neither — `candidateModel` is kept and the caller MUST
 * warn (`webTier: "none"`), never research silently blind.
 *
 * "Reachable" = `reachablePool` (callers pass `fallbackPool`, the models
 * actually seated in this debate — leader + participants) plus
 * `candidateModel`, filtered by the session model blocklist
 * (`model-blocklist.ts`): a model blocked earlier this session for a
 * non-retryable 401/403 is not a candidate — the same check
 * `pickDebateFallbackModel` above already applies, and neither clarifier.ts
 * nor loop-driver.ts consult the blocklist (it postdates both call sites).
 * Swapping in an unreachable id would fail participant/tool creation and
 * wedge research — see loop-driver.ts:620-626 for the same reasoning applied
 * to the Researcher stance.
 */
export async function pickResearchWebModel(
  candidateModel: string,
  reachablePool: string[],
  llm: CouncilLLM,
): Promise<{ model: string; webTier: "native" | "tavily" | "none" }> {
  const isBlocked = (id: string) => llm.isModelBlocked?.(id) === true;
  const reachable = [...new Set([candidateModel, ...reachablePool].filter((id) => !!id && !isBlocked(id)))];
  const tavily = await hasTavilyKey();
  // F5 — cheapest capable tier first. Within a tier: a native-web model (catalog
  // order, via getWebResearchModel), else — with Tavily — a tool-capable model,
  // the candidate first. Only when no tier qualifies does the old fallback hold.
  for (const bucket of researchTierBuckets(reachable)) {
    const native = getWebResearchModel(new Set(bucket));
    if (native) return noteFlagshipResearch({ model: native.id, webTier: "native" }, reachable);
    if (tavily) {
      const toolCapable = bucket.filter(acceptsResearchTools);
      const pick = toolCapable.includes(candidateModel) ? candidateModel : toolCapable[0];
      if (pick) return noteFlagshipResearch({ model: pick, webTier: "tavily" }, reachable);
    }
  }
  // No web capability on any reachable model: research runs codebase-only on
  // any tool-capable model, so a flagship candidate still yields to a cheaper one.
  const cheaper = isPremiumTier(candidateModel)
    ? researchTierBuckets(reachable)
        .flat()
        .find((id) => !isPremiumTier(id) && acceptsResearchTools(id))
    : undefined;
  return noteFlagshipResearch({ model: cheaper ?? candidateModel, webTier: tavily ? "tavily" : "none" }, reachable);
}

/**
 * F5 — research tier preference, cheapest CAPABLE first: `balanced` (the tier
 * the catalog's own council routing assigns the research role), then `fast`,
 * then models the catalog does not tier, and `premium` (the flagship leader
 * tier) last. councilprobe-3 spent $0.374 (21% of the council) running the
 * grounding-verify research pass on the flagship leader; research needs web
 * capability + tools, not the flagship's judgment.
 */
const RESEARCH_TIER_ORDER: ReadonlyArray<string | undefined> = ["balanced", "fast", undefined, "premium"];

function researchTierBuckets(ids: readonly string[]): string[][] {
  const tierOf = (id: string): string | undefined => {
    const tier = getModelInfo(id)?.tier;
    return tier && RESEARCH_TIER_ORDER.includes(tier) ? tier : undefined;
  };
  return RESEARCH_TIER_ORDER.map((tier) => ids.filter((id) => tierOf(id) === tier)).filter((b) => b.length > 0);
}

function isPremiumTier(id: string): boolean {
  return getModelInfo(id)?.tier === "premium";
}

/** Research drives builtin tools (web_search via Tavily, grep, read_file); catalog flag, default true. */
function acceptsResearchTools(id: string): boolean {
  return getModelInfo(id)?.supportsClientTools !== false;
}

function noteFlagshipResearch<T extends { model: string; webTier: "native" | "tavily" | "none" }>(
  choice: T,
  reachable: readonly string[],
): T {
  if (isPremiumTier(choice.model)) {
    logger.info(
      "orchestrator",
      "[council] research stays on a flagship (premium) model: no cheaper reachable model has the research capability",
      {
        model: choice.model,
        webTier: choice.webTier,
        reachable,
      },
    );
  }
  return choice;
}

/**
 * Marker the CouncilLLM.research catch-block embeds in its return string when a
 * provider crashes (it returns a string, never throws — see llm.ts:737). Used
 * to detect a failed research pass so we can fall back to another provider.
 */
export const RESEARCH_FAILED_MARKER = "[Research failed:";

/**
 * Runs council research on `primaryModel`; if the provider crashes (the
 * `[Research failed: …]` marker), retries ONCE on a pooled model resolving to a
 * DIFFERENT provider before giving up. Mirrors {@link pickDebateFallbackModel}.
 *
 * Motivating evidence: session de4bafe5ecb7 routed research to opencode-go
 * (Console Go "Upstream request failed") with no fallback. Research returned
 * only the failure marker → participants had zero citations to tag → evidence
 * density hard-zeroed → the debate scored "Low confidence 0%" despite being
 * substantive. debateWithRetry already had cross-provider fallback; research
 * did not.
 */
/**
 * #2 — run the research phase in an ISOLATED explore sub-agent (near-empty
 * context, budget-capped, independent compaction) instead of the in-process
 * 15-step generateText that accretes tool clutter into the council thread.
 * Returns the findings string on success; a `[Research failed: …]` marker string
 * on failure so `researchWithFallback` transparently falls back to `llm.research`.
 */
async function runResearchIsolated(
  runIsolatedTask: IsolatedTaskRunner,
  model: string,
  topic: string,
  conversationContext: string,
  traceCb: (t: string) => void,
  options: { internetFirst?: boolean },
): Promise<string> {
  traceCb(`[research] isolated explore sub-agent via ${model}`);
  // Keep the child near-empty — pass only the question + a bounded context slice
  // (the whole point is to NOT inherit the council's growing transcript).
  const ctxSlice =
    conversationContext.length > 4000
      ? `${conversationContext.slice(0, 4000)}\n…[context truncated]`
      : conversationContext;
  // Shared with buildResearchSystemPrompt (prompts.ts) — see research-mode.ts.
  // The old local copy named web_search only in the greenfield branch, so the
  // repo-first branch (the one that runs on every existing repo) pointed at no
  // external tool at all.
  const sourcePref = buildResearchSourcePreference(options.internetFirst === true);
  const prompt =
    `You are grounding a council debate with EVIDENCE. Research the question below and return concise, sourced findings.\n\n` +
    `## Question\n${topic}\n\n` +
    `## Debate context\n${ctxSlice}\n\n` +
    `## Instructions\n${sourcePref}\n` +
    `Return a compact "## Research Findings" section: only the concrete facts that bear on the question, each with its source (file:line or URL). ` +
    `Be terse and factual — no opinions, no recommendations. If you cannot find solid evidence, say so in one line.`;
  try {
    const result = await withDeadlineRace(
      () =>
        runIsolatedTask({
          agent: "explore",
          description: `Council research: ${topic.slice(0, 60)}`,
          prompt,
          // Pin the research-role model; bypasses the parent-tier cap in StreamRunner.
          modelId: model,
        }),
      getIsolatedTaskDeadlineMs(),
      "council-research",
    );
    if (result.success && result.output?.trim()) return result.output.trim();
    traceCb(`[research] isolated sub-agent produced nothing: ${result.error ?? "no output"}`);
    return `[Research failed: ${result.error ?? "isolated sub-agent produced no output"}]`;
  } catch (err) {
    const msg = describeError(err).message;
    traceCb(`[research] isolated sub-agent threw: ${msg}`);
    return `[Research failed: ${msg}]`;
  }
}

export async function researchWithFallback(
  llm: CouncilLLM,
  primaryModel: string,
  topic: string,
  conversationContext: string,
  signal: AbortSignal | undefined,
  traceCb: (t: string) => void,
  options: { internetFirst?: boolean },
  fallbackPool: string[],
  runIsolatedTask?: IsolatedTaskRunner,
): Promise<string> {
  // #2 — prefer the isolated explore sub-agent when the orchestrator wired one.
  // On any failure (marker) we transparently fall through to the legacy
  // in-process research below, preserving resilience for headless/degraded runs.
  if (runIsolatedTask && !signal?.aborted) {
    const iso = await runResearchIsolated(runIsolatedTask, primaryModel, topic, conversationContext, traceCb, options);
    if (!iso.includes(RESEARCH_FAILED_MARKER)) return iso;
    traceCb("[research] isolated sub-agent unavailable — falling back to in-process research");
  }
  const primary = await llm.research(primaryModel, topic, conversationContext, signal, traceCb, options);
  if (!primary.includes(RESEARCH_FAILED_MARKER) || signal?.aborted) return primary;

  const fallbackModel = pickDebateFallbackModel(primaryModel, fallbackPool, llm);
  if (!fallbackModel) return primary;

  traceCb(`[research] ${primaryModel} failed; retrying via ${fallbackModel} (different provider)`);
  try {
    const fb = await llm.research(fallbackModel, topic, conversationContext, signal, traceCb, options);
    if (!fb.includes(RESEARCH_FAILED_MARKER)) {
      traceCb(`[research] recovered via fallback ${fallbackModel}`);
      return fb;
    }
    // Both providers failed — surface the primary's marker so the existing
    // "research produced nothing" rendering still fires.
    return primary;
  } catch (err) {
    const msg = describeError(err).message;
    traceCb(`[research] fallback ${fallbackModel} also failed: ${msg}`);
    return primary;
  }
}

/**
 * Times every `debateWithRetryInner` exit path — success, retry, fallback and
 * total failure all cost wall-clock, and a slow FAILING speaker is exactly the
 * case worth seeing. Wrapping is why `durationMs` cannot drift out of sync with
 * the four separate returns inside.
 *
 * The number is per-SPEAKER. The only timed council rows today are
 * `debate_complete` (whole debate: 87s..1128s measured) and `council_summary`
 * — aggregates that cannot name the model responsible.
 */
export async function debateWithRetry(
  llm: CouncilLLM,
  model: string,
  system: string,
  prompt: string,
  signal: AbortSignal | undefined,
  traceCb: (t: string) => void,
  toolBudget: ToolBudget,
  fallbackPool: string[] = [],
  /**
   * Per-call usage sink. `llm.debate()` has always accepted this callback but
   * no debate call site passed it, so per-speaker spend never left the provider
   * layer (only the model-keyed aggregate in recordCouncilUsage). Threading it
   * here is what makes the rail's panel ledger real rather than estimated.
   * `modelUsed` is reported because a retry may land on a fallback model whose
   * pricing differs from the one originally selected.
   */
  onUsage?: (usage: CouncilCallUsage, modelUsed: string) => void,
): Promise<{
  text: string;
  toolCalls: Array<{ toolName: string; result?: unknown }>;
  failureReason?: string;
  attempts: number;
  durationMs: number;
}> {
  const startedAt = Date.now();
  const r = await debateWithRetryInner(llm, model, system, prompt, signal, traceCb, toolBudget, fallbackPool, onUsage);
  return { ...r, durationMs: Date.now() - startedAt };
}

async function debateWithRetryInner(
  llm: CouncilLLM,
  model: string,
  system: string,
  prompt: string,
  signal: AbortSignal | undefined,
  traceCb: (t: string) => void,
  toolBudget: ToolBudget,
  fallbackPool: string[] = [],
  onUsage?: (usage: CouncilCallUsage, modelUsed: string) => void,
): Promise<{
  text: string;
  toolCalls: Array<{ toolName: string; result?: unknown }>;
  failureReason?: string;
  attempts: number;
}> {
  // Every attempt below reports its own usage — a retry and a cross-provider
  // fallback are separately billed calls, so the ledger must see all of them,
  // not just the one whose text was ultimately used.
  const sink = (modelUsed: string) => (usage: CouncilCallUsage) => onUsage?.(usage, modelUsed);
  // Respect the circuit breaker — once a model has tripped, it stays
  // tool-disabled for the rest of this council run.
  const allowTools = debateAllowsTools(model) && !toolBudget.disabled.has(model);
  let firstError: string | undefined;
  try {
    const result = await llm.debate(
      model,
      system,
      prompt,
      signal,
      traceCb,
      { enableVerificationTools: allowTools },
      sink(model),
    );
    const text = (result.text ?? "").trim();
    if (text.length > 0) {
      // Non-empty response — reset the streak counter for this model.
      toolBudget.emptyStreak.set(model, 0);
      return { text: result.text, toolCalls: result.toolCalls ?? [], attempts: 1 };
    }
    firstError = "empty completion";
    // Empty WHILE tools were enabled → bump the streak; trip the breaker on
    // the Nth consecutive empty, so subsequent turns skip tools.
    if (allowTools) {
      const next = (toolBudget.emptyStreak.get(model) ?? 0) + 1;
      toolBudget.emptyStreak.set(model, next);
      if (next >= MAX_EMPTY_WITH_TOOLS) {
        toolBudget.disabled.add(model);
      }
    }
  } catch (err) {
    firstError = describeError(err).message;
  }

  // Retry once — if first attempt was tool-enabled and came back empty, the
  // reasoning model likely hit the step cap on a tool call without producing
  // text. Retry WITHOUT tools to guarantee analytical output.
  let retryError: string;
  let retryToolCalls: Array<{ toolName: string; result?: unknown }> = [];
  try {
    const retry = await llm.debate(
      model,
      system,
      prompt,
      signal,
      traceCb,
      { enableVerificationTools: false },
      sink(model),
    );
    const text = (retry.text ?? "").trim();
    if (text.length > 0) {
      return { text: retry.text, toolCalls: retry.toolCalls ?? [], attempts: 2 };
    }
    retryToolCalls = retry.toolCalls ?? [];
    retryError = "provider returned empty completion";
  } catch (err) {
    retryError = describeError(err).message;
  }

  // Both same-model attempts failed. Before dropping this speaker from the
  // debate, try ONE cross-provider fallback — the primary endpoint is either
  // overloaded (opencode-go "Upstream request failed") or param-rejecting, and
  // a third same-model hit would just fail identically. Skip when the caller
  // aborted (user cancellation must not be papered over by a fallback call).
  // Set only when the fallback call was actually made: it is a third, separately
  // billed call, so the reported attempts and reason must count it.
  let fallbackFailure: { model: string; error: string } | undefined;
  if (!signal?.aborted) {
    const fallbackModel = pickDebateFallbackModel(model, fallbackPool, llm);
    if (fallbackModel) {
      fallbackFailure = { model: fallbackModel, error: "provider returned empty completion" };
      try {
        const fb = await llm.debate(
          fallbackModel,
          system,
          prompt,
          signal,
          traceCb,
          { enableVerificationTools: false },
          sink(fallbackModel),
        );
        const text = (fb.text ?? "").trim();
        if (text.length > 0) {
          traceCb(`[debate] ${model} failed both attempts; recovered via fallback ${fallbackModel}`);
          return { text: fb.text, toolCalls: fb.toolCalls ?? [], attempts: 3 };
        }
      } catch (err) {
        const fbMsg = describeError(err).message;
        fallbackFailure.error = fbMsg;
        traceCb(`[debate] fallback ${fallbackModel} for ${model} also failed: ${fbMsg}`);
      }
    }
  }

  if (fallbackFailure) {
    return {
      text: "",
      toolCalls: retryToolCalls,
      failureReason:
        `all 3 attempts failed — initial: ${firstError}; retry: ${retryError}; ` +
        `fallback ${fallbackFailure.model}: ${fallbackFailure.error}`,
      attempts: 3,
    };
  }
  return {
    text: "",
    toolCalls: retryToolCalls,
    failureReason: `both attempts failed — initial: ${firstError}; retry: ${retryError}`,
    attempts: 2,
  };
}
