import { randomUUID } from "node:crypto";
import { hasTavilyKey } from "../mcp/mcp-keychain.js";
import { getModelInfo, getWebResearchModel } from "../models/registry.js";
import { detectProviderForModel } from "../providers/runtime.js";
import {
  clearCouncilSteer,
  drainCouncilSteer,
  formatSteerBlock,
  setActiveCouncilRun,
  shouldCouncilConverge,
} from "../state/council-steer.js";
import { logInteraction } from "../storage/index.js";
import type { CouncilPanelLedgerEntry, CouncilQuestionOption, CouncilStanceRow, StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { getIsolatedTaskDeadlineMs, withDeadlineRace } from "../utils/llm-deadline.js";
import { logger } from "../utils/logger.js";
import { getCouncilLanguage } from "../utils/settings.js";
import {
  formatVerifiedEvidence,
  logDroppedCitations,
  summarizeGroundingVerify,
  UNCHECKED_WEB_LABEL,
  validateGroundingCitations,
} from "./citation-validate.js";
import { addCouncilCallCost, createCouncilBudgetGuard } from "./cost.js";
import { buildCouncilSharedParts, contextBeyondBrief, joinCouncilSystem } from "./council-brief.js";
import {
  buildDebateCheckpoint,
  checkpointMatches,
  deleteDebateCheckpoint,
  restoreExchangeLogs,
  writeDebateCheckpoint,
} from "./debate-checkpoint.js";
import { resolveDebateSummary } from "./debate-summary.js";
import { reportDegraded } from "./degraded.js";
import { pickCouncilTaskModel } from "./leader.js";
import { councilStreamLivenessReader, tracedAsync, tracedGenerate } from "./llm.js";
import { createPanelLedger, LEADER_LEDGER_ROLE } from "./panel-ledger.js";
import { phaseDone, phaseStart } from "./phase-events.js";
import {
  buildFollowupPrompt,
  buildLeaderEvaluationPrompt,
  buildOpeningPrompt,
  buildResponsePrompt,
  buildRoundSummaryPrompt,
  type LeaderPriorVerdict,
} from "./prompts.js";
import { buildResearchSourcePreference, decideInternetFirst } from "./research-mode.js";
import { buildStanceRows } from "./stance.js";
import type {
  ClarifiedSpec,
  CouncilBudgetGuard,
  CouncilCallUsage,
  CouncilConfig,
  CouncilDegradedSink,
  CouncilGroundingVerifyTrace,
  CouncilLLM,
  CouncilParticipant,
  DebateStance,
  DebateState,
  IsolatedTaskRunner,
  LeaderEvaluation,
  QuestionResponder,
} from "./types.js";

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
function debateAllowsTools(modelId: string): boolean {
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
type ToolBudget = {
  emptyStreak: Map<string, number>;
  disabled: Set<string>;
};
function makeToolBudget(): ToolBudget {
  return { emptyStreak: new Map(), disabled: new Set() };
}
const MAX_EMPTY_WITH_TOOLS = 2;

/**
 * Hard ceiling — leader can extend `plannedRounds` up to but not past this.
 * A normal `/council` only: inside an `/ideal` run there is no round ceiling
 * (user decision: no limits) — see `absoluteMaxRounds()`.
 */
const ABSOLUTE_MAX_ROUNDS = 8;

/** The absolute round ceiling in effect: 8 for a normal council, none inside `/ideal`. */
function absoluteMaxRounds(): number {
  return isIdealRunUnlimited() ? Number.POSITIVE_INFINITY : ABSOLUTE_MAX_ROUNDS;
}

/** `now 5/8` in a normal council, `now 5` inside `/ideal` (no ceiling to show). */
function roundOfCeiling(current: number, ceiling: number): string {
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
/** Cap on the size of a single archived position. Anything longer is
 * trimmed and reported via `length`. Mirrors the goal of keeping the
 * follow-up memory record small enough to be reloaded cheaply. */
const ARCHIVE_EXCERPT_CHARS = 400;

// ── B2: the leader's judging bundle ──────────────────────────────────────────
//
// The judge was handed `exchangeLogs.flat().slice(-8)` and nothing else — a tail,
// not a view of the debate. Every panelist got `runningSummary` (the LLM-condensed
// state of rounds 1..N-1) via buildFollowupPrompt; the one participant grading the
// run did not. So evidence that satisfied a criterion in round 2 was invisible by
// round 4, and the verdict regressed for a reason that had nothing to do with the
// debate.
//
// Sizing, against numbers already in this repo rather than taste: council caps a
// single assembled context payload at MAX_CONTEXT_CHARS = 32_000 (context.ts:144)
// and the mechanical debate summary at TOTAL_CHARS = 16_000 (debate-summary.ts:22).
// The judging bundle is held under both at 6_000 (summary) + 18_000 (verbatim
// window) = 24_000 chars ≈ 6k est tokens by this repo's chars/4 estimator
// (CLAUDE.md → "The metered gate"), i.e. ~12k real provider tokens — a bounded
// add per round on a call that was previously unbounded in chars.
const LEADER_SUMMARY_CHARS = 6_000;
const LEADER_EXCHANGE_WINDOW_CHARS = 18_000;
/**
 * Today's window, kept as a FLOOR. The char budget extends the view backwards
 * from here; it must never shrink it, or a debate with long turns would hand the
 * judge less evidence than it gets today.
 */
const LEADER_MIN_TAIL_CHUNKS = 8;

/**
 * Assemble what the leader judges on: the condensed state of the debate so far
 * plus the widest verbatim tail that fits the char budget.
 *
 * Pure and total — it never throws — so the caller's fail-open path is only ever
 * needed for a fault in its own inputs.
 */
export function buildLeaderEvidenceBundle(opts: {
  /** Exchange chunks, oldest → newest. */
  exchanges: readonly string[];
  /** LLM-condensed state through the previous round; "" / undefined on round 1. */
  runningSummary?: string;
  minTailChunks?: number;
  maxExchangeChars?: number;
  maxSummaryChars?: number;
}): string {
  const minTail = opts.minTailChunks ?? LEADER_MIN_TAIL_CHUNKS;
  const maxExchange = opts.maxExchangeChars ?? LEADER_EXCHANGE_WINDOW_CHARS;
  const maxSummary = opts.maxSummaryChars ?? LEADER_SUMMARY_CHARS;

  const chunks = opts.exchanges.filter((c) => typeof c === "string" && c.trim().length > 0);
  // Floor first: exactly what the judge sees today, never less.
  const floorStart = Math.max(0, chunks.length - minTail);
  const picked = chunks.slice(floorStart);
  let used = picked.reduce((n, c) => n + c.length + 2, 0);
  // Then widen backwards while the budget allows.
  for (let i = floorStart - 1; i >= 0; i--) {
    const cost = chunks[i].length + 2;
    if (used + cost > maxExchange) break;
    picked.unshift(chunks[i]);
    used += cost;
  }
  const omitted = chunks.length - picked.length;

  const summaryRaw = (opts.runningSummary ?? "").trim();
  const summary =
    summaryRaw.length > maxSummary ? `${summaryRaw.slice(0, maxSummary)}\n[… summary truncated]` : summaryRaw;

  const parts: string[] = [];
  if (summary) {
    parts.push(`### Discussion state so far (condensed, all earlier rounds)\n${summary}`);
  }
  if (picked.length > 0) {
    const header =
      omitted > 0
        ? `### Recent exchanges, verbatim (${picked.length} shown, ${omitted} earlier turn(s) covered by the condensed state above)`
        : `### Exchanges, verbatim (complete)`;
    parts.push(`${header}\n${picked.join("\n\n")}`);
  }
  return parts.join("\n\n");
}

function makeExcerpt(text: string): { excerpt: string; length: number } {
  const trimmed = text.trim();
  return {
    excerpt: trimmed.length > ARCHIVE_EXCERPT_CHARS ? `${trimmed.slice(0, ARCHIVE_EXCERPT_CHARS)}…` : trimmed,
    length: trimmed.length,
  };
}

/**
 * Emit the observe-only `council-turn-length` harness event for one fully-assembled
 * speaker turn (opening statement or discussion turn). Reports char + word count so
 * a harness can measure council verbosity per role/model/round — NO truncation, NO
 * behaviour change. Best-effort: a no-op when the agent runtime is absent (normal
 * user mode) or the event kind is filtered out (MUONROI_HARNESS_EVENTS). Uses the
 * same globalThis.__muonroiAgentRuntime emitter as sprint-runner.ts.
 */
function emitCouncilTurnLength(args: {
  role: string;
  round: number;
  text: string;
  model: string;
  correlationId: string;
}): void {
  try {
    const ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    if (!ar || typeof ar.emitEvent !== "function") return;
    const trimmed = args.text.trim();
    ar.emitEvent({
      t: "event",
      kind: "council-turn-length",
      role: args.role,
      round: args.round,
      charCount: trimmed.length,
      wordCount: trimmed.length === 0 ? 0 : trimmed.split(/\s+/).filter(Boolean).length,
      model: args.model,
      correlationId: args.correlationId,
    });
  } catch (err) {
    // Observe-only telemetry — swallow so a harness hiccup can't break a debate turn.
    // Logged only under MUONROI_DEBUG_HARNESS (No-Silent-Catch) to keep TUI output clean.
    if (process.env.MUONROI_DEBUG_HARNESS === "1") {
      console.error(`[council] council-turn-length emit failed: ${(err as Error)?.message ?? String(err)}`);
    }
  }
}

/**
 * Lock-phrase detector. Counts what fraction of pair-turns in the latest round
 * contain explicit convergence signals. When ≥80% of pair-turns signal "lock",
 * we force shouldContinue=false regardless of leader judgment — sessions like
 * ea13da132dec showed leader continuing past 3 rounds of "Everything Locked"
 * statements because per-round leader-eval slice doesn't weight phrase
 * frequency the same way a code-side count does.
 *
 * Phrases are intentionally broad and language-aware — debate prompt forces
 * English but synthesis might leak some Vietnamese in cross-language sessions.
 */
const LOCK_PHRASES = [
  // English — original phrases (kept for backward compatibility)
  /\bever[yi]thing\s+(is\s+)?locked\b/i,
  /\bfully\s+aligned\b/i,
  /\bcomplete\s+agreement\b/i,
  /\bno\s+remaining\s+(disputes|disagreements|concerns)\b/i,
  /\bdesign\s+(is\s+)?locked\b/i,
  /\barchitectural\s+decisions\s+(are\s+)?locked\b/i,
  /\bagree\s+on\s+where\s+we['']?ve\s+landed\b/i,
  /\bready\s+to\s+(proceed|move|start)\s+to\s+implementation\b/i,
  /\blet['']?s\s+proceed\s+to\s+implementation\b/i,
  /\bfinal\s+(position|confirmation)\b/i,
  // English — broader convergence vocabulary (council-mode upgrade A)
  /\b(i\s+)?(fully\s+|completely\s+)?(agree|agreed|concur)\s+(with|on)\b/i,
  /\bsigned?\s+off\b/i,
  /\bship\s+it\b/i,
  /\bno\s+(further\s+|more\s+)?(objections?|concerns?|issues?)\b/i,
  /\bgreen[\s-]?light\b/i,
  /\blooks?\s+good\s+to\s+(me|go)\b/i,
  /\bgood\s+to\s+(go|ship|proceed)\b/i,
  // Vietnamese — cross-language session safety.
  // NOTE: JS regex `\b` is ASCII-only; accented chars like "í", "ý", "ậ" are
  // treated as non-word, so a trailing `\b` after them never matches. Use
  // `(?=\s|[.,!?;:]|$)` as an explicit word-end guard instead.
  /(^|\s)nh[ấâ]t\s+tr[íi](?=\s|[.,!?;:]|$)/i,
  /(^|\s)[đd][ồô]ng\s+[ýy]\s+(ho[àa]n\s+to[àa]n|v[ớơ]i)(?=\s|[.,!?;:]|$)/i,
  /(^|\s)kh[ôo]ng\s+c[òo]n\s+(g[òo]p\s+[ýy]|[ýy]\s+ki[ếê]n|tranh\s+lu[ậâ]n)(?=\s|[.,!?;:]|$)/i,
  /(^|\s)s[ẵã]n\s+s[àa]ng\s+(tri[ểê]n\s+khai|implement)(?=\s|[.,!?;:]|$)/i,
  /(^|\s)ch[ốô]t\s+(s[ổô]|l[ạa]i|design)(?=\s|[.,!?;:]|$)/i,
];

// Negation guard — if a lock-phrase candidate appears inside a negation
// envelope, treat as NOT locked. Common patterns: "we don't agree",
// "not fully aligned", "tôi không nhất trí". Negation must be within 24 chars
// upstream of the match (heuristic: typical clause length).
const NEGATION_HEAD =
  /\b(don'?t|do\s+not|does\s+not|doesn'?t|cannot|can'?t|not|no(t)?\s+yet|haven'?t|hasn'?t|kh[ôo]ng|ch[ưu]a)\b/i;

function looksLocked(text: string): boolean {
  if (!text || text.length < 20) return false;
  for (const re of LOCK_PHRASES) {
    const match = re.exec(text);
    if (!match) continue;
    // Negation guard: scan a small window upstream for a negation head.
    const windowStart = Math.max(0, match.index - 24);
    const upstream = text.slice(windowStart, match.index);
    if (NEGATION_HEAD.test(upstream)) continue;
    return true;
  }
  return false;
}

function convergenceRatio(turns: string[]): number {
  const usable = turns.filter((t) => t && t.trim().length >= 20);
  if (usable.length === 0) return 0;
  const locked = usable.filter(looksLocked).length;
  return locked / usable.length;
}

/** True when a participant turn produced no usable content (provider error
 * or empty completion). Used by the circuit breaker. */
function isFailedTurn(text: string): boolean {
  if (!text) return true;
  const t = text.trim();
  if (t.length === 0) return true;
  return /^\[debate failed:/i.test(t);
}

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

async function openingWithRetry(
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
  logInteraction(runId ?? "unknown", "council", {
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
  } catch {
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
    } catch {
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
const RESEARCH_FAILED_MARKER = "[Research failed:";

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
async function debateWithRetry(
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
  if (!signal?.aborted) {
    const fallbackModel = pickDebateFallbackModel(model, fallbackPool, llm);
    if (fallbackModel) {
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
        traceCb(`[debate] fallback ${fallbackModel} for ${model} also failed: ${fbMsg}`);
      }
    }
  }

  return {
    text: "",
    toolCalls: retryToolCalls,
    failureReason: `both attempts failed — initial: ${firstError}; retry: ${retryError}`,
    attempts: 2,
  };
}

export async function* runDebate(
  spec: ClarifiedSpec,
  config: CouncilConfig,
  llm: CouncilLLM,
): AsyncGenerator<StreamChunk, DebateState, unknown> {
  const { leaderModelId, participants, conversationContext, signal, debatePlan } = config;
  // C — resume from a prior per-round checkpoint when it matches this debate
  // (same problem statement + panel). On a match we skip research + openings and
  // the already-completed rounds, restoring the accumulated transcript. On any
  // mismatch (spec changed, panel re-resolved) we run fresh and let the stale
  // checkpoint be overwritten by the first new round.
  const resumeCp =
    config.resumeCheckpoint &&
    checkpointMatches(
      config.resumeCheckpoint,
      spec.problemStatement,
      participants.map((p) => p.model),
    )
      ? config.resumeCheckpoint
      : undefined;
  const resumed = resumeCp !== undefined;
  // Cross-provider fallback pool for debateWithRetry: leader + every
  // participant model, deduped. When a speaker's model fails both same-model
  // attempts, debateWithRetry retries once on the first pooled model whose
  // provider differs, so an overloaded provider (opencode-go) can't silently
  // drop a voice from the debate.
  const fallbackPool = Array.from(new Set([leaderModelId, ...participants.map((p) => p.model)]));
  // Correlation id for the observe-only council-turn-length telemetry (groups
  // per-turn length samples by run). sessionId in production; a stable literal
  // for direct callers/tests that omit runId.
  const turnCorrelationId = config.runId ?? "council";
  const researchSkipOverride = config.researchSkipOverride === true;
  const leaderNeedsResearch = config.leaderNeedsResearch;
  // HINT only — "is there local source to prefer?". The research MODE is
  // resolved per research call by decideInternetFirst, against the accurate,
  // blocklist-aware web tier pickResearchWebModel reports there. See
  // research-mode.ts for why neither signal decides this alone.
  const repoIsEmpty = config.repoIsEmpty === true;
  const externalTopic = config.externalTopic === true;
  const costAware = config.costAware === true;
  // FC3 — per-council cost budget. From the caller when it owns the council's whole
  // spend (runCouncil counts the pre-debate calls too), else from the stats the
  // llm bills into, measured from here. Only OPTIONAL work consults it: a spent
  // budget declines to START more, never aborts a call, and never touches
  // synthesis. The decline is recorded on the guard (`state.budgetStop`) and is
  // not a degraded step.
  const budget: CouncilBudgetGuard | undefined =
    config.budget ?? (llm.councilStats ? createCouncilBudgetGuard(llm.councilStats) : undefined);
  const budgetBlocks = (what: string): boolean => {
    if (!budget?.exceeded()) return false;
    budget.skip(what);
    return true;
  };
  // FC3 — isolated sub-agent work (research, grounding-verify) runs outside this council's own
  // LLM, so its spend never reaches `stats.cost` by itself. The sub-agent runner already
  // recorded its usage to the session; the result carries those same figures, which are added to
  // the council's cost (and so seen by the budget guard) WITHOUT recording them a second time.
  const costStats = llm.councilStats;
  const isolatedTask: IsolatedTaskRunner | undefined =
    config.runIsolatedTask && costStats
      ? async (request) => {
          const result = await config.runIsolatedTask!(request);
          if (result.usage) {
            try {
              addCouncilCallCost(
                costStats,
                request.description.startsWith("Council grounding-verify") ? "grounding_verify" : "research_isolated",
                result.usage.modelId,
                result.usage,
              );
            } catch (err) {
              logger.error("orchestrator", "[council.cost] isolated task cost accumulation failed", {
                description: request.description,
                message: err instanceof Error ? err.message : String(err),
              });
            }
          }
          return result;
        }
      : config.runIsolatedTask;
  // Feature B — resolved council debate language. The chosen language IS the
  // debate language (no translate-back pass). "auto" (default) follows the
  // user's brief; "english" is the historical behavior; any other value pins
  // the debate prose to that locale. Threaded into every debate/eval/summary
  // prompt below. config.debateLanguage lets a caller/test override the setting.
  const debateLanguage = config.debateLanguage ?? getCouncilLanguage();
  const active: CouncilParticipant[] = [];
  const openingFailures: Array<{ model: string; role: string; error: string }> = [];
  const exchangeLogs: Map<string, string[]> = new Map();
  const archive: import("./types.js").DebateArchiveEntry[] = [];
  let runningSummary = "";
  let researchFindings: string | undefined;
  let lastEvidenceDensity: number | undefined;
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
  let groundingVerifyRan = false;
  let groundingVerifyText = "";
  let verifiedEvidence: string | undefined;
  // T-obs — audit record of the pass, returned on the state for the council trace.
  let groundingVerifyTrace: CouncilGroundingVerifyTrace | undefined;
  const citationCwd = config.cwd ?? process.cwd();
  /** `ranAtRound`: the round whose evaluation follows, or "post" after the round loop. */
  const runGroundingVerifyPass = async function* (
    ranAtRound: number | "post",
  ): AsyncGenerator<StreamChunk, void, unknown> {
    if (groundingVerifyRan) return;
    const preText = [...exchangeLogs.values()].flat().join("\n\n");
    if (
      !isolatedTask ||
      externalTopic ||
      !groundingVerifyEnabled() ||
      signal?.aborted ||
      computeEvidenceDensity(preText) >= GROUNDING_VERIFY_THRESHOLD
    ) {
      return;
    }
    groundingVerifyRan = true;
    if (budgetBlocks("grounding_verify")) return;
    const runIsolatedTask = isolatedTask;
    const gvStart = Date.now();
    // F5 — same cheaper-capable-model rule as research (was: leaderModelId).
    const { model: gvModel } = await pickResearchWebModel(leaderModelId, fallbackPool, llm);
    yield phaseStart({
      phaseId: "phase:grounding-verify",
      kind: "grounding_verify",
      label: "Grounding verification",
      detail: "verifying claims against evidence",
    });
    const gvTraces: string[] = [];
    // T-obs (M6): "failed" unless the verifier reports otherwise.
    const gvEnd: { outcome: "ok" | "empty" | "failed" } = { outcome: "failed" };
    const gvOut = yield* tracedAsync(
      () =>
        runGroundingVerify(
          runIsolatedTask,
          gvModel,
          spec.problemStatement,
          preText,
          (t) => gvTraces.push(t),
          (o) => {
            gvEnd.outcome = o;
          },
        ),
      { phase: "research", label: "Verifying claims against evidence", role: "verify" },
    );
    for (const t of gvTraces) yield { type: "council_status" as const, content: t };
    yield phaseDone({
      phaseId: "phase:grounding-verify",
      kind: "grounding_verify",
      label: "Grounding verification",
      startedAt: gvStart,
    });
    if (!gvOut) {
      groundingVerifyTrace = summarizeGroundingVerify(
        undefined,
        ranAtRound,
        gvModel,
        gvEnd.outcome === "ok" ? "empty" : gvEnd.outcome,
      );
      return;
    }
    // R29 — validate citations before anything counts or is fed.
    const validated = validateGroundingCitations(gvOut, citationCwd);
    groundingVerifyTrace = summarizeGroundingVerify(validated, ranAtRound, gvModel, "ok");
    if (validated.dropped.length > 0) {
      logDroppedCitations(validated, gvModel, citationCwd);
      yield {
        type: "council_status" as const,
        content:
          `[grounding-verify] dropped ${validated.dropped.length} unresolvable citation(s): ` +
          validated.dropped
            .slice(0, 3)
            .map((d) => `${d.citation} (${d.reason})`)
            .join("; "),
      };
    }
    // Only fold into the density input when it produced file-verified
    // citations — appending pure [UNVERIFIED] output would LOWER density, and
    // URL-only rows are unchecked so they never count (fix round 1, I3).
    if (countCitations(validated.text) > 0) {
      groundingVerifyText = validated.text;
    }
    // Fed to the evaluations + synthesis: file-verified rows, plus URL-only rows
    // under an explicit "unchecked web evidence" label.
    const fed = formatVerifiedEvidence(validated);
    if (fed) {
      verifiedEvidence = fed;
      yield {
        type: "council_message" as const,
        councilMessage: {
          kind: "research" as const,
          speaker: { role: "verify", model: gvModel },
          text:
            validated.webRows.length > 0
              ? `${validated.text}\n${UNCHECKED_WEB_LABEL}\n${validated.webRows.join("\n")}`
              : validated.text,
        },
      };
    }
  };
  // Per-session circuit breaker for verification tools. Models that return
  // empty completions twice in a row while tools were enabled get bumped to
  // tool-free for the remainder of this council run.
  const toolBudget = makeToolBudget();
  // Track which models we've already announced as tool-disabled so we don't
  // emit the same "circuit breaker tripped" message every round.
  const announcedDisabled = new Set<string>();
  // Owner's Part E rule — warn at most once per debate run when NEITHER a
  // native-web model nor a Tavily key is reachable (initial research + any
  // number of mid-debate research calls would otherwise repeat the identical
  // warning every round).
  let researchWebWarned = false;

  // C — restore accumulated state before any phase runs when resuming.
  if (resumeCp) {
    for (const p of resumeCp.active) active.push(p);
    for (const [k, v] of restoreExchangeLogs(resumeCp)) exchangeLogs.set(k, v);
    for (const a of resumeCp.archive) archive.push(a);
    runningSummary = resumeCp.runningSummary;
    researchFindings = resumeCp.researchFindings;
    yield {
      type: "content",
      content: `\n> Resuming debate from round ${resumeCp.roundCount + 1} — restored ${resumeCp.roundCount} completed round(s), ${active.length} participant(s), skipping research + opening statements.\n`,
    };
  }

  // Sprint-2 item 3 — prefetch per-stance recall NOW so the research phase below
  // shadows its latency instead of the opening block paying it cold. The recall
  // needs only roles + problemStatement (both already known), not research
  // findings, so firing it here is safe. Skipped on resume (openings are skipped);
  // never throws (makeStanceRecall's contract, plus the defensive .catch). Awaited
  // in the opening block. A null result leaves every opening unseeded.
  const stanceRecallPromise: Promise<Map<string, string> | null> | null =
    !resumed && config.stanceRecall
      ? config
          .stanceRecall(Array.from(new Set(participants.map((p) => p.role))), spec.problemStatement)
          .catch(() => null)
      : null;

  // ── Leader decides: research needed? (skipped if user overrode upstream) ──
  // Reuse the leader's upstream research decision (computed once in runCouncil)
  // when available; only run the classifier here for direct callers that did not
  // pre-compute it. Avoids a duplicate leader-tier LLM call per council run.
  // On resume the research phase already ran — never re-run it.
  const needsResearch = resumed
    ? false
    : externalTopic
      ? false
      : researchSkipOverride
        ? false
        : (leaderNeedsResearch ??
          (yield* evaluateResearchNeed(spec, leaderModelId, conversationContext, llm, costAware, config.onDegraded)));

  if (researchSkipOverride) {
    yield {
      type: "content",
      content: `\n> Research skipped by user override.\n`,
    };
  }

  if (needsResearch) {
    const p0Start = Date.now();
    const researchCandidate = participants.find((c) => c.role === "research") ?? participants[0];
    // Owner's Part E rule — route THIS research call to a reachable, non-blocked
    // native-web model when one exists; fall back to Tavily; warn once when
    // neither is reachable. `researchCandidate` (a live reference into
    // `participants`) is intentionally left untouched: the swap applies to the
    // research call only, not to the stance's model for the rest of the debate.
    const { model: researchModel, webTier } = await pickResearchWebModel(researchCandidate.model, fallbackPool, llm);
    if (webTier === "none" && !researchWebWarned) {
      researchWebWarned = true;
      yield {
        type: "content",
        content:
          `\n> ⚠ Council research: no web-research-native model is reachable and no Tavily key is configured. ` +
          `Researching from the codebase + model knowledge only — no live web findings. ` +
          `Configure a native-web model or a Tavily API key for grounded web research.\n`,
      } as StreamChunk;
    }
    // Resolved HERE, not upstream: webTier is the blocklist-aware answer to
    // "can we actually research the web on this call?", and repoIsEmpty is the
    // hint about whether anything local exists to prefer.
    const internetFirst = decideInternetFirst({ webCapable: webTier !== "none", repoIsEmpty });
    yield phaseStart({
      phaseId: "phase:research",
      kind: "research",
      label: internetFirst ? "Research (internet-first)" : "Research",
      detail: `via ${researchModel}`,
    });

    const researchTraces: string[] = [];
    const researchStartedAt = Date.now();
    researchFindings = yield* tracedAsync(
      () =>
        researchWithFallback(
          llm,
          researchModel,
          spec.problemStatement,
          conversationContext,
          signal,
          (t) => researchTraces.push(t),
          { internetFirst },
          fallbackPool,
          isolatedTask,
        ),
      {
        phase: "research",
        label: internetFirst ? "Researching (internet-first)" : "Researching codebase",
        detail: spec.problemStatement.slice(0, 80),
        role: "research",
        // Research is a single long generateText (up to ~10 min / 15 tool steps)
        // with a quiet main stream — the phase most easily misread as hung, and
        // the one whose cost the per-round numbers could not account for.
        liveness: councilStreamLivenessReader(),
      },
    );
    // CQ-22: emit research tool traces as council_status
    for (const trace of researchTraces) {
      yield { type: "council_status" as const, content: trace };
    }
    yield phaseDone({
      phaseId: "phase:research",
      kind: "research",
      label: "Research",
      startedAt: p0Start,
      detail: `via ${researchModel}`,
    });
    // A failed research call returns a "[Research failed: …]" placeholder once
    // both primary and fallback providers are exhausted. It is a truthy string,
    // so injecting it verbatim (below) would plant a fake "Research Findings"
    // block into every opening/round prompt. Detect it and show a clean status
    // note instead of the raw placeholder.
    const researchFailed = !!researchFindings && researchFindings.includes(RESEARCH_FAILED_MARKER);
    yield {
      type: "council_message" as const,
      councilMessage: {
        kind: "research" as const,
        speaker: { role: researchCandidate.role, model: researchModel },
        text: researchFailed
          ? "⚠ Research unavailable — both providers failed. The council proceeds on the panel's own knowledge (no external findings injected)."
          : (researchFindings ?? ""),
        // Spans researchWithFallback including any fallback provider attempt.
        // Measured per-speaker debate turns summed to only ~3.7 min against a
        // ~507s historical `debate_complete`, so the balance is here.
        durationMs: Date.now() - researchStartedAt,
      },
    };
  }

  // Only enrich when research actually produced findings — never fold the
  // "[Research failed: …]" placeholder into the debate context.
  const enrichedContext =
    researchFindings && !researchFindings.includes(RESEARCH_FAILED_MARKER)
      ? `${conversationContext}\n\n---\n\n## Research Findings\n${researchFindings}`
      : conversationContext;

  // Per-speaker turns + real spend for the rail's panel block. Accumulated from
  // each turn's usage callback (debateWithRetry, leader evaluations) — the only
  // places role and billing are both in scope. Declared at the FUNCTION body
  // scope (indent 2), NOT inside `if (!resumed)`: the opening closures capture
  // it, and on resume the rounds + synthesis still need it. MUST be initialized
  // before `openingPromises` builds its closures — the opening usage callback
  // fires during that map's execution, so a later `const panelLedger` triggered
  // a TDZ "Cannot access 'panelLedger' before initialization" that aborted every
  // council run (no panelist produced an opening statement).
  const panelLedger = createPanelLedger({ sessionId: config.runId });

  // ── Phase 1: Parallel opening statements ───────────────────────────────────
  // Skipped entirely on resume — `active` was restored from the checkpoint so
  // re-running openings would both waste tokens and reset the debated positions.
  if (!resumed) {
    const p1Start = Date.now();
    yield phaseStart({
      phaseId: "phase:opening",
      kind: "opening",
      label: "Opening analysis",
      detail: `${participants.length} participants in parallel`,
    });

    // Sprint-2 item 3 — per-stance recall. Fire one stance-weighted recall per
    // unique role before openings; fold each role's seed into that participant's
    // opening context so every stance opens grounded in the experience its lens
    // cares about. Bounded + failure-tolerant inside the injected fn; a null/empty
    // result leaves openings unchanged.
    // Await the recall prefetched before the research phase (stanceRecallPromise
    // above) — its latency was hidden behind research, not paid cold here. Null
    // when there is no client, on resume, or when the recall failed.
    const stanceSeeds: Map<string, string> | null = stanceRecallPromise ? await stanceRecallPromise : null;

    // Telemetry baseline for the shipped per-stance weighting: how many unique
    // roles asked for a seed vs how many actually landed one (+ total seed chars).
    // Fires only when a recall was attempted (stanceRecallPromise set), so the
    // direct-runDebate tests that pass no stanceRecall stay silent. Consistently
    // empty seededRoles in prod = the recall path is broken again (the ~9.3s-vs-
    // timeout guillotine this feature fixed). logInteraction is fail-open.
    if (stanceRecallPromise) {
      const seededRoles = stanceSeeds ? [...stanceSeeds.keys()] : [];
      const seedChars = stanceSeeds ? [...stanceSeeds.values()].reduce((n, s) => n + s.length, 0) : 0;
      logInteraction(config.runId ?? "unknown", "council", {
        eventSubtype: "stance_recall",
        data: { uniqueRoles: new Set(participants.map((p) => p.role)).size, seededRoles, seedChars },
      });
    }

    const openingPromises = participants.map((self) => {
      const partner = participants.find((c) => c.role !== self.role) ?? participants[0];
      const seed = stanceSeeds?.get(self.role)?.trim();
      const selfContext = seed
        ? `${enrichedContext}\n\n---\n\n## Experience recall — ${self.stance?.name ?? self.role} lens\n${seed}`
        : enrichedContext;
      const { system, prompt } = buildOpeningPrompt({
        speakerRole: self.role,
        partnerRole: partner.role,
        speakerStance: self.stance,
        partnerStance: partner.stance,
        spec,
        outputShape: debatePlan?.outputShape,
        conversationContext: selfContext,
        language: debateLanguage,
      });
      const startedAt = Date.now();
      const openingLabel = self.stance?.name ?? self.role;
      return openingWithRetry(
        llm,
        self.model,
        system,
        prompt,
        (usage, modelUsed) => panelLedger.recordUsage(openingLabel, modelUsed, usage, "opening"),
        config.runId,
      ).then((r) => ({
        role: self.role,
        model: self.model,
        stance: self.stance,
        position: r.text,
        error: r.text ? null : (r.error ?? "empty completion after retries"),
        attempts: r.attempts,
        durationMs: Date.now() - startedAt,
      }));
    });

    const openings = yield* tracedAsync(() => Promise.all(openingPromises), {
      phase: "opening",
      label: `Generating opening statements (${participants.length} participants in parallel)`,
      // Newline-joined "Name — lens" roster so the composing placeholder shows WHAT
      // each speaker is tasked to argue (A: live debate preview) instead of a bare
      // spinner during the atomic generateText window.
      detail: formatSpeakerRoster(participants),
      // Promise.all does not pump this generator, so `elapsedMs` freezes while
      // the openings run. Push-based stream counters keep the heartbeat honest.
      liveness: councilStreamLivenessReader(),
    });

    yield { type: "content", content: "\n── Opening Analysis ──\n" };
    for (const o of openings) {
      const speakerRole = o.stance?.name ?? o.role;
      if (o.error) {
        openingFailures.push({ model: o.model, role: speakerRole, error: o.error });
        yield {
          type: "council_message",
          councilMessage: {
            kind: "debate",
            speaker: { role: speakerRole, model: o.model },
            round: 0,
            text: `[Error: ${o.error}]`,
            attempts: o.attempts,
            failureReason: o.error,
            durationMs: o.durationMs,
          },
        };
      } else {
        active.push({ role: o.role as any, model: o.model, position: o.position, stance: o.stance });
        archive.push({
          round: 0,
          role: o.role as any,
          model: o.model,
          stanceName: o.stance?.name,
          ...makeExcerpt(o.position),
        });
        yield {
          type: "council_message",
          councilMessage: {
            kind: "debate",
            speaker: { role: speakerRole, model: o.model },
            round: 0,
            text: o.position,
            attempts: o.attempts,
            durationMs: o.durationMs,
          },
        };
        emitCouncilTurnLength({
          role: speakerRole,
          round: 0,
          text: o.position,
          model: o.model,
          correlationId: turnCorrelationId,
        });
      }
    }

    yield phaseDone({
      phaseId: "phase:opening",
      kind: "opening",
      label: "Opening analysis",
      startedAt: p1Start,
      detail: `${active.length}/${participants.length} participants succeeded`,
    });
  }

  if (active.length < 2) {
    yield {
      type: "content",
      content:
        active.length === 0
          ? "\nNo panelist produced an opening statement — there is nothing to debate.\n"
          : "\nNot enough successful openings for discussion.\n",
    };
    // Even a single-opening debate is worth persisting (F9) — a deterministic
    // synthesis of whatever position survived beats an empty research artifact.
    // ZERO openings is a different case: the caller aborts instead of asking the
    // leader to invent a verdict from the brief (session e74e820c6417).
    return {
      spec,
      exchangeLogs,
      runningSummary: resolveDebateSummary({ runningSummary: "", active, archive }),
      roundCount: 0,
      researchFindings,
      active,
      archive,
      openingFailures,
    };
  }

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
  let roundCount = 0;
  const planKind = debatePlan?.outputShape?.kind;
  const {
    maxRounds: plannedMaxRounds,
    effectiveCeiling,
    kindCapped,
  } = resolveDebateRoundBudget(planKind, debatePlan?.plannedRounds);
  let maxRounds = plannedMaxRounds;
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
    maxRounds = Math.min(perRoundFocus.length, effectiveCeiling);
    effectivePlannedRounds = maxRounds;
  }
  const ceilingNote = kindCapped
    ? ` (hard ceiling ${effectiveCeiling} for ${planKind})`
    : Number.isFinite(absoluteMaxRounds())
      ? ` (hard ceiling ${ABSOLUTE_MAX_ROUNDS})`
      : " (no round ceiling)";
  yield {
    type: "content",
    content: `\n> Leader-proposed debate budget: ${maxRounds} round${maxRounds === 1 ? "" : "s"}${ceilingNote}.\n`,
  };
  // P3 — structured budget/ceiling for the context rail. These are locals here,
  // invisible to the council entrypoint, so they ride a separate council_meta
  // patch that the UI upsert-merges with the leader/panel patch.
  yield {
    type: "council_meta",
    councilMeta: {
      roundBudget: maxRounds,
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
        `\n> ${perRoundFocus.length} items selected but this debate's round ceiling allows only ${maxRounds} — ` +
        `arguing the first ${maxRounds}.\n`,
    };
  }

  // Pairs that fail twice in a row are dropped from subsequent rounds so the
  // remaining participants don't keep retrying a broken model and inflating
  // the persistent transcript with failure noise.
  const consecutivePairFailures = new Map<string, number>();
  const droppedPairKeys = new Set<string>();
  // Stop debate entirely after two consecutive rounds where ≥50% of pairs fail
  // — the LLM is clearly under provider stress and more rounds won't help.
  let consecutiveRoundFailures = 0;
  // P5 — topic carried from the prior round's leader nextRoundFocus, shown as the
  // next round's heading in the round-grouped transcript.
  let nextTopic: string | undefined;
  // B5 — prior round's aligned criteriaMet, so each round's directive/verdict
  // and the post-debate unmet-flag know what is still open. Empty before round 1
  // → the round-1 directive treats every criterion as unmet.
  let lastCriteriaMet: boolean[] = [];
  // Index-aligned to spec.successCriteria: criteria the leader judged closable
  // only AFTER the debate. Kept beside lastCriteriaMet so the escalation
  // boundary, the round receipt and the post-debate card all read one source.
  let lastCriteriaDeferred: boolean[] = [];
  // B1 — the REASON the leader gave for each criterion's last verdict, index-
  // aligned to spec.successCriteria. Fed back into the next round's evaluation so
  // the judge grades against what it already concluded instead of re-deriving
  // every criterion from a tail of the transcript. Not restored from a checkpoint
  // (the checkpoint carries the flags, not the prose) — a resumed run simply
  // shows "(no reason recorded)" until the first fresh evaluation refills it.
  let lastCriteriaEvidence: string[] = [];
  // Latest per-criterion stance rows, refreshed after each leader evaluation.
  // Carried out of the loop so the closing synthesis can name who ended the run
  // still opposing (the conclusion card's Dissent section) — a converged verdict
  // otherwise erases the position the council existed to hear argued.
  let lastStanceRows: CouncilStanceRow[] = [];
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
  let lastRoundOwnDeferred: boolean[] = [];
  // Defect (b) — the coverage extension is granted at most once per debate.
  let coverageExtensionUsed = false;
  // S5 — announce this run as the one accepting steering. The UI has no other
  // way to learn the key: /council uses the session id, /ideal's loop-driver
  // passes its own run id.
  setActiveCouncilRun(config.runId);
  // Wall clock for the post-debate run receipt. Stamped here rather than at the
  // council entrypoint so it measures the DEBATE, not the clarify interview the
  // user was answering (which can idle for minutes on a human).
  const debateStartedAt = Date.now();
  // B4 — leader auto-remedy progress tracking. `bestCriteriaMetCount` is the
  // high-water mark of pinned criteria met; `roundsSinceProgress` counts
  // consecutive evaluated rounds that produced no NEW met criterion. Auto-extend
  // fires only while progress is being made; a stuck criterion (no progress for
  // 2 rounds) stops the budget burn and drops to a diagnostic closing verdict.
  let bestCriteriaMetCount = 0;
  let roundsSinceProgress = 0;
  // B4 interactive escalation — fires at most once per debate. `escalation`
  // records the user's choice at a stop-with-unmet boundary for the DebateState.
  let escalated = false;
  let escalation: DebateState["escalation"] | undefined;

  // C — restore round-loop continuity from the checkpoint. `maxRounds` takes the
  // checkpointed budget (which may have been extended past the plan). The within-
  // run heuristics that reset safely (droppedPairKeys, consecutiveRoundFailures,
  // consecutivePairFailures, escalated) are intentionally NOT restored — a fresh
  // start for them at most re-tries a previously-dropped pair, never corrupts
  // state. The loop start is derived below from `roundCount`.
  if (resumeCp) {
    roundCount = resumeCp.roundCount;
    maxRounds = Math.max(maxRounds, resumeCp.maxRounds);
    lastCriteriaMet = [...resumeCp.lastCriteriaMet];
    bestCriteriaMetCount = resumeCp.bestCriteriaMetCount;
    roundsSinceProgress = resumeCp.roundsSinceProgress;
    nextTopic = resumeCp.nextTopic;
  }

  // Shared applier for the two stop-with-unmet boundaries (leader voluntarily
  // stopped, or the budget exhausted while stuck/at ceiling). Reassigns the
  // loop's round budget via closure; returns whether the debate should keep
  // going. Caller must have already checked the gate (responder wired, flag on,
  // not yet escalated, criteria unmet).
  //
  // Debt 3 reachability audit: `runEscalationPrompt`'s `respondToQuestion`
  // await (below) has no deadline, but it is not reachable from an unattended
  // run. Every call site is gated on `config.respondToQuestion &&` before this
  // function is even entered (see the three call sites in this file); /ideal's
  // sprint-internal `runCouncil` calls set `sprintPlanningMode: true`, which
  // council/index.ts:1555 folds into `autoAcceptEscalation` — the `if` right
  // below short-circuits before ever calling the responder. /ideal's own
  // initial (CB-1) debate and the discovery-council-runner call `runDebate`
  // directly and never set `config.respondToQuestion` at all, so the
  // `config.respondToQuestion &&` gate at every call site is false and this
  // function never runs. Agent-convened councils set `suppressPreDebateCards:
  // true`, which also feeds `autoAcceptEscalation`. Only the interactive
  // `/council` slash command and the CLI-heuristic auto-council leave this
  // live, both with a human present — correct to wait.
  async function* escalateStop(
    stuck: boolean,
    pinnedUnmet: number,
    openList: string[],
  ): AsyncGenerator<StreamChunk, "extend" | "stop", unknown> {
    escalated = true;
    // No interactive user is answering mid-tool-call (agent-convened run), so a
    // blocking escalation card would hang the council. Auto-accept (= conclude
    // with the best synthesis so far) without emitting the card. Mirrors the
    // "empty/failed answer → accept" fallback runEscalationPrompt already uses.
    if (config.autoAcceptEscalation) {
      // D6 — `auto: true` records that NO card was shown, so a persisted
      // artifact can say honestly "auto-accepted" instead of implying a
      // human made this choice.
      escalation = { action: "accept", auto: true };
      return "stop";
    }
    const dec = yield* runEscalationPrompt({
      respondToQuestion: config.respondToQuestion!,
      openCriteria: openList,
      pinnedUnmet,
      stuck,
      atAbsoluteMax: maxRounds >= absoluteMaxRounds(),
      currentMax: maxRounds,
    });
    escalation = { action: dec.action, grantedRounds: dec.grantedRounds || undefined };
    if (dec.action === "extend" && dec.grantedRounds > 0) {
      maxRounds += dec.grantedRounds;
      roundsSinceProgress = 0;
      if (!nextTopic) nextTopic = `Close the unmet criteria: ${openList.join("; ")}`;
      return "extend";
    }
    return "stop";
  }

  // C — on resume, `roundCount` was seeded to the last completed round so the
  // loop continues at roundCount+1; a fresh run starts at 1 (roundCount=0).
  for (let round = roundCount + 1; round <= maxRounds; round++) {
    // User cancelled mid-debate — stop before spending another round of
    // parallel pair LLM calls. The caller (runCouncil) re-checks the signal at
    // its next phase boundary and skips synthesis too.
    if (signal?.aborted) {
      yield { type: "content", content: `\n> Debate cancelled by user.\n` };
      break;
    }
    // S5 — "force convergence now". Checked BEFORE a round starts, never during
    // one: the round that was already running is allowed to finish and be
    // graded, so converging costs nothing that was mid-flight and discards
    // nothing that was paid for. `roundCount` already reflects the last
    // COMPLETED round, so synthesis sees the real total.
    if (round > 1 && shouldCouncilConverge(config.runId)) {
      yield {
        type: "content",
        content: `\n> Converging at your request — skipping the remaining rounds and going straight to synthesis.\n`,
      };
      break;
    }
    // FC3 — a round past the planned ones is optional work; with the budget spent
    // none starts, whichever path granted it (leader, coverage, auto-remedy, user).
    if (round > effectivePlannedRounds && budgetBlocks("extra_round")) break;
    roundCount = round;
    // Set when the user extends the debate at this round's stop boundary (B4
    // escalation). Guards the convergence-exit below so a user "extend" isn't
    // immediately overridden by a lock-phrase convergence break.
    let userExtendedThisRound = false;
    const p2Start = Date.now();
    const roundPhaseId = `phase:round-${round}`;
    yield phaseStart({
      phaseId: roundPhaseId,
      kind: "round",
      label: `Discussion round ${round}`,
    });

    // Canonicalize key by sorting roles so symmetric pairs (A↔B and B↔A)
    // collapse to a single entry. With only 2 active participants the ring
    // topology would otherwise emit both (i=0,i=1) and run the same logical
    // pair twice, producing duplicate "X → Y" turns in every round.
    const pairs: Array<{ a: CouncilParticipant; b: CouncilParticipant; key: string }> = [];
    const seenPairKeys = new Set<string>();
    for (let i = 0; i < active.length; i++) {
      const a = active[i];
      const b = active[(i + 1) % active.length];
      const [r1, r2] = [a.role, b.role].sort();
      const key = `${r1}<>${r2}`;
      if (seenPairKeys.has(key)) continue;
      seenPairKeys.add(key);
      if (droppedPairKeys.has(key)) continue;
      if (!exchangeLogs.has(key)) exchangeLogs.set(key, []);
      pairs.push({ a, b, key });
    }
    if (pairs.length === 0) {
      yield {
        type: "content",
        content: `\n> All debate pairs disabled by circuit breaker — ending debate at round ${round - 1}.\n`,
      };
      roundCount = round - 1;
      break;
    }

    // P5 — round lifecycle for the grouped transcript. `roundRec` closes over
    // this round's participants/pairCount/emergent/topic; a running record now,
    // a guaranteed done record on every exit below.
    // Surface the task-adaptive persona (or model id), never the internal
    // implement/verify/research cost-tier slot — that slot is a routing detail
    // that misleads on analysis/decision topics (observed session dd34c59c63e9:
    // an "evaluation" debate showed a bogus "implement" member).
    const roundParticipants = active.map((p) => p.stance?.name ?? p.model);
    // Stance-matrix column keys. Deliberately `stance?.name ?? role` — the SAME
    // expression the per-turn `speaker.role` uses (see the exchange emit below),
    // NOT roundParticipants' `?? model` fallback. The rail resolves its palette
    // slot + sigil by that key, so any divergence would paint a matrix column in
    // a different color from the speaker bar it refers to.
    const stanceRoster = active.map((p) => p.stance?.name ?? p.role);
    const roundEmergent = round > effectivePlannedRounds;
    const roundTopic = nextTopic;
    // C2 — this round's item scoping, when the debate was scoped
    // (CouncilConfig.perRoundFocus). undefined once every entry has already
    // been argued (e.g. the leader extended past the scoped rounds) — those
    // rounds fall back to arguing the whole plan, same as an unscoped debate.
    const roundItemFocus = perRoundFocus[round - 1];
    const roundRec = (
      state: "running" | "done",
      patch: Partial<import("../types/index.js").CouncilRoundRecord> = {},
    ): StreamChunk => ({
      type: "council_round" as const,
      councilRound: {
        round,
        state,
        topic: roundTopic,
        itemId: roundItemFocus?.id,
        participants: roundParticipants,
        pairCount: pairs.length,
        // Each surviving pair exchanges twice (a→b, then b→a), so this is the
        // turn denominator the rail's progress bar needs. Computed here because
        // `pairs` has already dropped circuit-broken pairs — a count derived
        // downstream from the participant list would over-promise.
        turnsExpected: pairs.length * 2,
        emergent: roundEmergent,
        ...patch,
      },
    });
    yield roundRec("running");

    // B5 — pre-round leader DIRECTIVE. Before the exchanges run, the leader
    // states this round's goal and which pinned criteria are still unmet, so it
    // visibly conducts each round instead of only grading afterwards. Gated on
    // pinned criteria (nothing to steer toward otherwise) + the conductor flag.
    // Captured in `roundDirective` so it also lands on the round record's
    // `directive` field below — durable in the conclusion card, not only the
    // ephemeral live bubble a user misses if they look away mid-debate.
    //
    // S5 — user steering applies HERE, at the round boundary, never mid-turn.
    // Drained (not peeked) so one nudge shapes one round instead of dominating
    // the rest of the debate. Emitted even when the conductor is off, because a
    // human instruction that silently evaporated would be worse than a directive
    // that carries nothing else.
    const steerNow = drainCouncilSteer(config.runId);
    const steerBlock = formatSteerBlock(steerNow);
    let roundDirective: string | undefined;
    // The leader half, kept apart from `roundDirective` (which is the display /
    // round-record composition of human steer + leader directive). Speakers must
    // receive the two LABELLED SEPARATELY, so the round prompt takes them as two
    // fields rather than one blob — a human instruction and the leader conducting
    // are different kinds of authority and must not read as one voice.
    let leaderDirectiveBlock = "";
    if (steerBlock || (leaderConductorEnabled() && spec.successCriteria.length > 0)) {
      const base =
        leaderConductorEnabled() && spec.successCriteria.length > 0
          ? buildLeaderDirective(round, spec.successCriteria, lastCriteriaMet, roundTopic)
          : "";
      leaderDirectiveBlock = base;
      roundDirective = [steerBlock, base].filter(Boolean).join("\n\n");
      yield {
        type: "council_message" as const,
        councilMessage: {
          kind: "leader" as const,
          phase: "directive" as const,
          speaker: { role: "Leader", model: leaderModelId },
          round,
          text: roundDirective,
        },
      };
    }

    const pairResults = yield* tracedAsync(
      () =>
        Promise.all(
          pairs.map(async ({ a, b, key }) => {
            const log = exchangeLogs.get(key)!;
            const chunks: Array<{
              label: string;
              text: string;
              toolCalls?: Array<{ toolName: string; result?: unknown }>;
              traces?: string[];
              failureReason?: string;
              attempts?: number;
              durationMs?: number;
            }> = [];

            try {
              let aResponse: string;
              let bResponse: string;
              let aToolCalls: Array<{ toolName: string; result?: unknown }> = [];
              let bToolCalls: Array<{ toolName: string; result?: unknown }> = [];

              const aLabel = a.stance?.name ?? a.role;
              const bLabel = b.stance?.name ?? b.role;
              if (round === 1) {
                const aPrompt = buildResponsePrompt({
                  speakerRole: a.role,
                  partnerRole: b.role,
                  speakerStance: a.stance,
                  partnerStance: b.stance,
                  speakerPosition: a.position,
                  partnerPosition: b.position,
                  spec,
                  language: debateLanguage,
                  focus: roundItemFocus?.text,
                });
                const aTraces: string[] = [];
                const aResult = await debateWithRetry(
                  llm,
                  a.model,
                  aPrompt.system,
                  aPrompt.prompt,
                  signal,
                  (t) => aTraces.push(t),
                  toolBudget,
                  fallbackPool,
                  (usage, modelUsed) => panelLedger.recordUsage(aLabel, modelUsed, usage, `round ${round}`),
                );
                panelLedger.recordTurn(aLabel, a.model);
                aResponse = aResult.text;
                aToolCalls = aResult.toolCalls;
                log.push(`[${aLabel}]: ${aResponse}`);
                chunks.push({
                  label: `[${aLabel}] → [${bLabel}]`,
                  text: aResponse,
                  toolCalls: aToolCalls,
                  traces: aTraces,
                  failureReason: aResult.failureReason,
                  attempts: aResult.attempts,
                  durationMs: aResult.durationMs,
                });

                const bPrompt = buildResponsePrompt({
                  speakerRole: b.role,
                  partnerRole: a.role,
                  speakerStance: b.stance,
                  partnerStance: a.stance,
                  speakerPosition: b.position,
                  partnerPosition: aResponse,
                  spec,
                  language: debateLanguage,
                  focus: roundItemFocus?.text,
                });
                const bTraces: string[] = [];
                const bResult = await debateWithRetry(
                  llm,
                  b.model,
                  bPrompt.system,
                  bPrompt.prompt,
                  signal,
                  (t) => bTraces.push(t),
                  toolBudget,
                  fallbackPool,
                  (usage, modelUsed) => panelLedger.recordUsage(bLabel, modelUsed, usage, `round ${round}`),
                );
                panelLedger.recordTurn(bLabel, b.model);
                bResponse = bResult.text;
                bToolCalls = bResult.toolCalls;
                log.push(`[${bLabel}]: ${bResponse}`);
                chunks.push({
                  label: `[${bLabel}] → [${aLabel}]`,
                  text: bResponse,
                  toolCalls: bToolCalls,
                  traces: bTraces,
                  failureReason: bResult.failureReason,
                  attempts: bResult.attempts,
                  durationMs: bResult.durationMs,
                });
              } else {
                // No longer pass the full exchange history — `runningSummary` (LLM-
                // generated condensation) plus the partner's latest single position
                // is enough for the next stance turn. Replaying every prior message
                // is what caused the 3M-token requests in production.
                const aPrompt = buildFollowupPrompt({
                  speakerRole: a.role,
                  partnerRole: b.role,
                  speakerStance: a.stance,
                  partnerStance: b.stance,
                  partnerPosition: b.position,
                  speakerLastPosition: a.position,
                  round,
                  runningSummary,
                  spec,
                  language: debateLanguage,
                  steering: steerBlock || undefined,
                  leaderDirective: leaderDirectiveBlock || undefined,
                  focus: roundItemFocus?.text,
                });
                const aTraces: string[] = [];
                const aResult = await debateWithRetry(
                  llm,
                  a.model,
                  aPrompt.system,
                  aPrompt.prompt,
                  signal,
                  (t) => aTraces.push(t),
                  toolBudget,
                  fallbackPool,
                  (usage, modelUsed) => panelLedger.recordUsage(aLabel, modelUsed, usage, `round ${round}`),
                );
                panelLedger.recordTurn(aLabel, a.model);
                aResponse = aResult.text;
                aToolCalls = aResult.toolCalls;
                log.push(`[${aLabel}] (round ${round}): ${aResponse}`);
                chunks.push({
                  label: `[${aLabel}] → [${bLabel}]`,
                  text: aResponse,
                  toolCalls: aToolCalls,
                  traces: aTraces,
                  failureReason: aResult.failureReason,
                  attempts: aResult.attempts,
                  durationMs: aResult.durationMs,
                });

                const bPrompt = buildFollowupPrompt({
                  speakerRole: b.role,
                  partnerRole: a.role,
                  speakerStance: b.stance,
                  partnerStance: a.stance,
                  partnerPosition: aResponse,
                  speakerLastPosition: b.position,
                  round,
                  runningSummary,
                  spec,
                  language: debateLanguage,
                  steering: steerBlock || undefined,
                  leaderDirective: leaderDirectiveBlock || undefined,
                  focus: roundItemFocus?.text,
                });
                const bTraces: string[] = [];
                const bResult = await debateWithRetry(
                  llm,
                  b.model,
                  bPrompt.system,
                  bPrompt.prompt,
                  signal,
                  (t) => bTraces.push(t),
                  toolBudget,
                  fallbackPool,
                  (usage, modelUsed) => panelLedger.recordUsage(bLabel, modelUsed, usage, `round ${round}`),
                );
                panelLedger.recordTurn(bLabel, b.model);
                bResponse = bResult.text;
                bToolCalls = bResult.toolCalls;
                log.push(`[${bLabel}] (round ${round}): ${bResponse}`);
                chunks.push({
                  label: `[${bLabel}] → [${aLabel}]`,
                  text: bResponse,
                  toolCalls: bToolCalls,
                  traces: bTraces,
                  failureReason: bResult.failureReason,
                  attempts: bResult.attempts,
                  durationMs: bResult.durationMs,
                });
              }

              // Only update positions when response is non-empty (avoid clearing on LLM error)
              if (bResponse) b.position = bResponse;
              if (aResponse) a.position = aResponse;
              return { key, chunks, error: null as string | null };
            } catch (err: unknown) {
              return { key, chunks, error: err instanceof Error ? err.message : String(err) };
            }
          }),
        ),
      {
        phase: "exchange",
        label: `Discussion round ${round} (${pairs.length} pair${pairs.length === 1 ? "" : "s"})`,
        // Distinct speakers with their lens (A: live debate preview) — dedup by
        // formatted line so a speaker appearing in two pairs shows once.
        detail: formatSpeakerRoster(pairs.flatMap((p) => [p.a, p.b])),
        // THE case this exists for: each pair turn can run to the 5-min council
        // ceiling on a reasoning model, and Promise.all never pumps this
        // generator — `elapsedMs` freezes and a healthy 15-min round looks hung.
        // These counters come off the token stream, so they keep advancing.
        liveness: councilStreamLivenessReader(),
      },
    );

    yield { type: "content", content: `\n── Round ${round} ──\n` };
    // Track failures so the circuit breaker can fire after this round.
    let failedPairCount = 0;
    for (const pr of pairResults) {
      const pairFailed = pr.chunks.every((c) => isFailedTurn(c.text));
      if (pairFailed) {
        failedPairCount++;
        const prev = consecutivePairFailures.get(pr.key) ?? 0;
        const next = prev + 1;
        consecutivePairFailures.set(pr.key, next);
        if (next >= 2) {
          droppedPairKeys.add(pr.key);
          yield {
            type: "content",
            content: `\n> Pair \`${pr.key}\` dropped after 2 consecutive failed rounds.\n`,
          };
        }
      } else {
        consecutivePairFailures.set(pr.key, 0);
      }

      // Archive entries — only successful turns, with size-bounded excerpts.
      for (const chunk of pr.chunks) {
        const labelParts = chunk.label.match(/\[([^\]]+)\] → \[([^\]]+)\]/);
        const speakerName = labelParts?.[1] ?? "speaker";
        const partnerName = labelParts?.[2] ?? "partner";
        const failed = isFailedTurn(chunk.text);
        if (labelParts && !failed) {
          const speaker = active.find((a) => (a.stance?.name ?? a.role) === speakerName);
          if (speaker) {
            archive.push({
              round,
              role: speaker.role,
              model: speaker.model,
              stanceName: speaker.stance?.name,
              ...makeExcerpt(chunk.text),
              toolsUsed: chunk.toolCalls?.map((t) => t.toolName),
            });
          }
        }
        if (failed) {
          // Render a single muted line for failed turns. Always include the
          // failure reason so the user can distinguish "model overloaded" from
          // "prompt rejected" — opaque "turn skipped" hid real provider bugs
          // in past sessions (cd238632c2bf had ~50% skips with no explanation).
          const reason = chunk.failureReason ?? "no content produced (provider returned empty after retry)";
          yield {
            type: "content",
            content: `\n>  ⨯  **${speakerName}** → ${partnerName} _(skipped: ${reason})_\n`,
          };
        } else {
          const modelId = active.find((a) => (a.stance?.name ?? a.role) === speakerName)?.model ?? "";
          yield {
            type: "council_message" as const,
            councilMessage: {
              kind: "debate" as const,
              speaker: { role: speakerName, model: modelId },
              partner: { role: partnerName },
              round,
              text: chunk.text.trim(),
              toolCalls: chunk.toolCalls?.map((t) => ({ name: t.toolName })),
              attempts: chunk.attempts,
              durationMs: chunk.durationMs,
            },
          };
          emitCouncilTurnLength({
            role: speakerName,
            round,
            text: chunk.text,
            model: modelId,
            correlationId: turnCorrelationId,
          });
        }
        for (const trace of chunk.traces ?? []) {
          yield { type: "council_status" as const, content: trace };
        }
      }
      if (pr.error) {
        yield { type: "content", content: `[Discussion error: ${pr.error}]\n` };
      }
    }

    yield phaseDone({
      phaseId: roundPhaseId,
      kind: "round",
      label: `Discussion round ${round}`,
      startedAt: p2Start,
      detail: `${pairs.length} pair${pairs.length === 1 ? "" : "s"} exchanged`,
    });

    // Surface circuit-breaker trips so the user knows why a Flash-tier
    // stance suddenly stopped producing [CONFIRMED via …] tags.
    for (const m of toolBudget.disabled) {
      if (!announcedDisabled.has(m)) {
        announcedDisabled.add(m);
        yield {
          type: "content",
          content: `\n> Tool-verification circuit breaker tripped for \`${m}\` after ${MAX_EMPTY_WITH_TOOLS} consecutive empty completions. Subsequent turns from this model will run tool-free.\n`,
        };
      }
    }

    // ── Per-round persistence: emit [Council Round N] system message ──────────
    // Keep successful turns in full; replace failed turns with a one-line
    // stub carrying the failureReason. Stubs are tiny (well under 200 chars)
    // so they don't bloat context, but they preserve enough information that
    // a future /export or /resume can explain why a participant fell silent
    // mid-debate — opaque skip-only persistence hid real provider bugs.
    const roundSummaryText = pairResults
      .flatMap((pr) => pr.chunks)
      .map((c) => {
        if (isFailedTurn(c.text)) {
          const reason = c.failureReason ?? "no content produced";
          return `${c.label} (skipped): ${reason}`;
        }
        const toolSuffix = c.toolCalls?.length ? ` [tools: ${c.toolCalls.map((t) => t.toolName).join(", ")}]` : "";
        const retrySuffix = c.attempts && c.attempts > 1 ? " [recovered on retry]" : "";
        return `${c.label}${retrySuffix}: ${c.text}${toolSuffix}`;
      })
      .join("\n\n");
    if (roundSummaryText) {
      const roundPersistText = `[Council Round ${round}]\n${roundSummaryText}`;
      yield { type: "council_status" as const, content: roundPersistText };
    }

    // ── Circuit breaker: stop early on sustained provider failure ─────────────
    const failureRatio = pairs.length > 0 ? failedPairCount / pairs.length : 0;
    if (failureRatio >= 0.5) {
      consecutiveRoundFailures++;
      yield {
        type: "content",
        content: `\n> Round ${round}: ${failedPairCount}/${pairs.length} pairs failed (provider stress). Consecutive bad rounds: ${consecutiveRoundFailures}.\n`,
      };
      if (consecutiveRoundFailures >= 2) {
        yield {
          type: "content",
          content: `\n> Circuit breaker: aborting debate after ${consecutiveRoundFailures} consecutive failure-heavy rounds — proceeding to synthesis with what we have.\n`,
        };
        yield roundRec("done", {
          leaderDecision: "circuit-break",
          leaderReason: "provider stress — circuit breaker",
          directive: roundDirective,
        });
        break;
      }
    } else {
      consecutiveRoundFailures = 0;
    }

    // S1c (fix round 1, I1) — verify the debate's load-bearing claims BEFORE
    // the evaluation that can stop the debate. Any round's evaluation may stop
    // it (the eval prompt biases toward stopping early), so the pass runs before
    // the first evaluation whose trigger conditions hold (weak density, bridge
    // wired, flag on, in-repo topic), at most once per debate; that evaluation
    // and every later one get the rows. A debate whose density only turns weak
    // after its last evaluation still runs the pass after the loop (synthesis).
    yield* runGroundingVerifyPass(round);

    // ── Leader evaluation (replaces self-evaluated convergence) ──────────────
    const evalPhaseId = `phase:evaluation-${round}`;
    const evalStart = Date.now();
    yield phaseStart({
      phaseId: evalPhaseId,
      kind: "evaluation",
      label: `Leader evaluation (round ${round})`,
    });
    // Panel ledger refresh — emitted every round (not gated on pinned criteria,
    // unlike the stance rows below) so the rail can answer "which panelist is
    // this run paying for" even on a debate with no success criteria.
    if (panelLedger.hasEntries()) {
      yield { type: "council_meta" as const, councilMeta: { panelLedger: panelLedger.snapshot() } };
    }
    const flatExchanges = [...exchangeLogs.values()].flat();
    // B2 — the judge gets the condensed state of the debate PLUS the widest
    // verbatim tail that fits the budget, not just the last 8 chunks. Fail open:
    // any fault here degrades to exactly today's bundle rather than failing the
    // round (a lost evaluation costs the whole round's outcome).
    let allExchangeText: string;
    try {
      allExchangeText = buildLeaderEvidenceBundle({ exchanges: flatExchanges, runningSummary });
    } catch (err) {
      // logger, not console.error: in TUI mode console output goes nowhere a
      // user or a later investigation can read, and this is exactly the line
      // someone will look for when a round grades oddly. logger writes
      // synchronously to ~/.muonroi-cli/debug.log.
      logger.error(
        "orchestrator",
        `[council] leader evidence bundle failed on round ${round}, falling back to the 8-chunk tail: ${(err as Error)?.message}`,
        { round, error: err, stack: (err as Error)?.stack?.split("\n").slice(0, 3) },
      );
      allExchangeText = flatExchanges.slice(-8).join("\n\n");
    }
    // B1 — the leader's OWN verdict entering this round, read BEFORE the
    // assignment below overwrites it. Empty on round 1 (and whenever no criteria
    // are pinned), which renders nothing.
    const priorVerdicts = buildPriorVerdicts(
      spec.successCriteria,
      lastCriteriaMet,
      lastCriteriaDeferred,
      lastCriteriaEvidence,
    );
    // F3 — the leader's own evaluation failure, if any (reported once the
    // fallback loop below has run, so the entry says whether it recovered).
    let leaderEvalFailed = false;
    let leaderEvalFailure: unknown;
    let evaluation = yield* evaluateDebate(
      spec,
      allExchangeText,
      round,
      leaderModelId,
      llm,
      costAware,
      undefined,
      debateLanguage,
      stanceRoster,
      (usage, modelUsed) => panelLedger.recordUsage(LEADER_LEDGER_ROLE, modelUsed, usage, `evaluate r${round}`),
      priorVerdicts,
      roundItemFocus?.text,
      (err) => {
        leaderEvalFailed = true;
        leaderEvalFailure = err;
      },
      verifiedEvidence,
      round >= maxRounds,
    );
    panelLedger.recordTurn(LEADER_LEDGER_ROLE, leaderModelId);
    // Eval robustness: the leader's cost-tier eval model can be on a flaky proxy
    // (Console Go glm/kimi → "Upstream request failed") while panel models on
    // other providers stay healthy. Rather than surface "evaluation unavailable"
    // and lose the round outcome, retry the eval on each healthy model in the
    // fallback pool before giving up. Bounded (pool is small) and only runs on the
    // failure path, so successful evals pay nothing.
    if (!evaluation) {
      // Which model the primary eval already tried (skip re-hitting it). Defensive
      // against a partially-mocked leader module in tests — if we can't resolve
      // it, skip the fallback loop rather than throw.
      let firstTried: string | null = null;
      try {
        firstTried = pickCouncilTaskModel("evaluate_round", leaderModelId, costAware);
      } catch (err) {
        logger.warn("orchestrator", "[council] eval fallback skipped: evaluate_round model unresolvable", {
          round,
          leaderModelId,
          error: describeError(err).message,
        });
        firstTried = null;
      }
      if (firstTried) {
        for (const fallbackModel of fallbackPool) {
          if (fallbackModel === firstTried) continue;
          // Fix 2 — skip a candidate that already failed non-retryably
          // (401/403 + SDK isRetryable:false) earlier in this session rather
          // than repeat the identical rejected eval call.
          if (llm.isModelBlocked?.(fallbackModel)) continue;
          evaluation = yield* evaluateDebate(
            spec,
            allExchangeText,
            round,
            leaderModelId,
            llm,
            costAware,
            fallbackModel,
            debateLanguage,
            stanceRoster,
            (usage, modelUsed) => panelLedger.recordUsage(LEADER_LEDGER_ROLE, modelUsed, usage, `evaluate r${round}`),
            priorVerdicts,
            roundItemFocus?.text,
            undefined,
            verifiedEvidence,
            round >= maxRounds,
          );
          if (evaluation) break;
        }
      }
    }
    if (leaderEvalFailed) {
      const { message } = describeError(leaderEvalFailure);
      reportDegraded(
        config.onDegraded,
        "evaluate",
        new Error(
          `round ${round}: ${message}${evaluation ? " (recovered on a fallback model)" : " (evaluation unavailable)"}`,
        ),
        // Another panel model graded the round → recovered; nobody did → degraded.
        evaluation ? "recovered" : "degraded",
      );
    }

    if (evaluation) {
      if (typeof evaluation.evidenceDensity === "number") {
        lastEvidenceDensity = evaluation.evidenceDensity;
      }
      const metCount = evaluation.criteriaStatus.filter((c) => c.met).length;
      const total = evaluation.criteriaStatus.length;
      // B2/B3: project this round's evaluation onto the PINNED spec criteria
      // (index-aligned, best-effort text match as a fallback) and push it to the
      // rail so the user sees live ✓/○ against the exact outcome they saw — not
      // an opaque "N/M". Only when the spec has real pinned criteria.
      const hasPinned = spec.successCriteria.length > 0;
      // Snapshot the met-set as it stood ENTERING this round, before the
      // assignment below overwrites it. This is the round receipt's delta base.
      const prevRoundMet = lastCriteriaMet.slice();
      // C2b — thread THIS round's entering state through as `prior` so a
      // criterion the reply never touches carries forward instead of resetting
      // (see alignCriteriaField). `lastCriteriaMet`/`lastCriteriaDeferred`/
      // `lastCriteriaEvidence` still hold the PRIOR round's values here — the
      // reassignments below happen after these reads. Called through
      // `alignCriteriaField` directly (not the `alignCriteriaMet` wrapper) so
      // `metResult.carried` is available for the round-record's observability
      // field; deferred/evidence share the identical carried set (same
      // pinned/status pair drives the match), so only `metResult.carried` is
      // surfaced downstream.
      const metResult = hasPinned
        ? alignCriteriaField(
            spec.successCriteria,
            evaluation.criteriaStatus,
            (s) => s?.met === true,
            lastCriteriaMet.length > 0 ? lastCriteriaMet : undefined,
          )
        : undefined;
      const aligned = metResult ? metResult.values : [];
      const carriedCriteria = metResult
        ? metResult.carried.reduce<number[]>((acc, wasCarried, i) => {
            if (wasCarried) acc.push(i);
            return acc;
          }, [])
        : [];
      const alignedDeferred = hasPinned
        ? alignCriteriaDeferred(
            spec.successCriteria,
            evaluation.criteriaStatus,
            lastCriteriaDeferred.length > 0 ? lastCriteriaDeferred : undefined,
          )
        : [];
      if (hasPinned) lastCriteriaDeferred = alignedDeferred;
      // C2b fix — recompute WITHOUT a prior: this is deliberately the same
      // call `alignCriteriaDeferred` made pre-C2b, so `lastRoundOwnDeferred`
      // answers "did this round's own reply grade it deferred" and never
      // inherits an earlier round's carried flag. See the declaration above
      // for why `zeroEngagementCriteria` needs this instead of `alignedDeferred`.
      const thisRoundOwnDeferred = hasPinned
        ? alignCriteriaDeferred(spec.successCriteria, evaluation.criteriaStatus)
        : [];
      if (hasPinned) lastRoundOwnDeferred = thisRoundOwnDeferred;
      // B1 — carry the leader's stated REASON per criterion into the next round's
      // prompt, so a verdict can be defended or explicitly revised rather than
      // silently re-rolled. C2b: also carries forward an omitted criterion's own
      // prior evidence text (rather than resetting to "") for the same reason.
      if (hasPinned) {
        lastCriteriaEvidence = alignCriteriaEvidence(
          spec.successCriteria,
          evaluation.criteriaStatus,
          lastCriteriaEvidence.length > 0 ? lastCriteriaEvidence : undefined,
        );
      }
      // Count of pinned criteria still open this round AND still movable by more
      // debate — used by both auto-remedy and the interactive escalation
      // boundaries below. Criteria the leader marked `deferred` are excluded on
      // purpose: they are closable only after the debate (code landed, tests run),
      // so counting them here makes the run extend itself against a wall.
      const pinnedUnmet = hasPinned ? aligned.filter((m, i) => !m && !alignedDeferred[i]).length : 0;
      if (hasPinned) {
        // Stance rows are built from the SAME evaluation that produced `aligned`,
        // so the rail's ✓/○ marks and its "who is on which side" sigils can never
        // disagree. buildStanceRows always returns one row per pinned criterion —
        // a criterion the leader skipped arrives all-null ("not argued"), never
        // as silent agreement.
        const stanceRows = buildStanceRows({
          criteria: spec.successCriteria,
          criteriaStatus: evaluation.criteriaStatus,
          roster: stanceRoster,
        });
        lastStanceRows = stanceRows;
        yield {
          type: "council_meta" as const,
          councilMeta: { criteriaMet: aligned, stanceRows },
        };
        // B5: feed next round's directive + final unmet-flag.
        //
        // B1 — this stays a REPLACEMENT, deliberately. The obvious fix for the
        // observed regression (a criterion MET in round 2 reading unmet in round
        // 3) is an OR-accumulation ratchet here: `aligned[i] || lastCriteriaMet[i]`.
        // Rejected. A ratchet makes a genuine regression inexpressible — once a
        // criterion latched true, a panelist demolishing it in a later round could
        // never be recorded, and the run would report criteria met that the debate
        // had since disproved. That is a worse failure than the one being fixed,
        // and it would hide it: the leader would keep mis-grading and the ratchet
        // would paper over the symptom. The regression is fixed at its cause
        // instead — the judge now sees its own prior verdict and the evidence that
        // produced it (B1 + B2), and is instructed that reversing MET requires
        // naming what un-did it. Regression stays possible; it just has to be
        // argued.
        lastCriteriaMet = aligned;
        // B4: track progress against the PINNED criteria. A round that meets a new
        // criterion resets the stuck counter; a round that meets nothing new
        // increments it. Auto-remedy reads these to decide extend-vs-give-up.
        const pinnedMetNow = aligned.filter(Boolean).length;
        if (pinnedMetNow > bestCriteriaMetCount) {
          bestCriteriaMetCount = pinnedMetNow;
          roundsSinceProgress = 0;
        } else {
          roundsSinceProgress++;
        }
      }
      yield phaseDone({
        phaseId: evalPhaseId,
        kind: "evaluation",
        label: `Leader evaluation (round ${round})`,
        startedAt: evalStart,
        detail: `${metCount}/${total} criteria met · ${evaluation.reason.slice(0, 80)}`,
      });
      // B5: post-round VERDICT. With pinned criteria + conductor on, list each
      // criterion's ✓/○ and the focus handed to the next round; otherwise fall
      // back to the plain one-line eval (pre-B5 behavior).
      const verdictText =
        leaderConductorEnabled() && hasPinned
          ? buildLeaderVerdict(spec.successCriteria, aligned, evaluation.reason, evaluation.nextRoundFocus)
          : `${metCount}/${total} criteria met — ${evaluation.reason}`;
      yield {
        type: "council_message" as const,
        councilMessage: {
          kind: "leader" as const,
          phase: leaderConductorEnabled() && hasPinned ? ("verdict" as const) : undefined,
          speaker: { role: "Leader", model: leaderModelId },
          round,
          text: verdictText,
          // Spans every evaluateDebate attempt including fallback models, so a
          // leader that ate the round is attributable rather than hidden inside
          // the `debate_complete` aggregate.
          durationMs: Date.now() - evalStart,
        },
      };

      // P5 — guaranteed done record for this round. Decision reflects the
      // LEADER's intent (extend / continue / stop); a later code-side convergence
      // override that stops the loop is a separate mechanism and doesn't rewrite
      // the leader's stated call. Carry the leader's nextRoundFocus to the next
      // round's topic.
      const leaderDecision =
        typeof evaluation.extendRounds === "number" && evaluation.extendRounds > 0
          ? ("extend" as const)
          : evaluation.shouldContinue
            ? ("continue" as const)
            : ("stop" as const);
      yield roundRec("done", {
        criteriaMet: metCount,
        criteriaTotal: total,
        leaderReason: evaluation.reason,
        leaderDecision,
        nextRoundFocus: evaluation.nextRoundFocus,
        directive: roundDirective,
        // Receipt inputs, frozen at grading time. `prevRoundMet` is captured
        // BEFORE `lastCriteriaMet` was overwritten above, so the delta reflects
        // what THIS round moved rather than the running total.
        stanceRows: lastStanceRows.length > 0 ? lastStanceRows : undefined,
        prevCriteriaMet: prevRoundMet.length > 0 ? prevRoundMet : undefined,
        // C2b — which pinned criteria (by index) this round's evaluation did
        // NOT address, so their status above was carried rather than judged.
        carriedCriteria: carriedCriteria.length > 0 ? carriedCriteria : undefined,
      });
      nextTopic = evaluation.nextRoundFocus;

      if (evaluation.needsResearch && evaluation.researchQuery && !externalTopic && !budgetBlocks("mid_research")) {
        const midPhaseId = `phase:mid-research-${round}`;
        const midStart = Date.now();
        const researchCandidate = participants.find((c) => c.role === "research") ?? participants[0];
        // Owner's Part E rule — same web-capability routing as the initial
        // research phase above (pickResearchWebModel), applied to every
        // mid-debate research call too, not just the first one.
        const { model: midResearchModel, webTier: midWebTier } = await pickResearchWebModel(
          researchCandidate.model,
          fallbackPool,
          llm,
        );
        if (midWebTier === "none" && !researchWebWarned) {
          researchWebWarned = true;
          yield {
            type: "content",
            content:
              `\n> ⚠ Council research: no web-research-native model is reachable and no Tavily key is configured. ` +
              `Researching from the codebase + model knowledge only — no live web findings. ` +
              `Configure a native-web model or a Tavily API key for grounded web research.\n`,
          } as StreamChunk;
        }
        yield phaseStart({
          phaseId: midPhaseId,
          kind: "mid_research",
          label: "Mid-debate research",
          detail: evaluation.researchQuery.slice(0, 80),
        });
        const midTraces: string[] = [];
        const findings = yield* tracedAsync(
          () =>
            researchWithFallback(
              llm,
              midResearchModel,
              evaluation.researchQuery!,
              enrichedContext,
              signal,
              (t) => midTraces.push(t),
              { internetFirst: decideInternetFirst({ webCapable: midWebTier !== "none", repoIsEmpty }) },
              fallbackPool,
              isolatedTask,
            ),
          {
            phase: "research",
            label: "Mid-debate research",
            detail: evaluation.researchQuery.slice(0, 80),
            role: "research",
          },
        );
        // CQ-22: emit mid-debate research tool traces
        for (const trace of midTraces) {
          yield { type: "council_status" as const, content: trace };
        }
        yield phaseDone({
          phaseId: midPhaseId,
          kind: "mid_research",
          label: "Mid-debate research",
          startedAt: midStart,
          detail: evaluation.researchQuery.slice(0, 80),
        });
        // Research may return empty / whitespace-only when tools fail or the
        // model finds nothing concrete. Render a visible marker so the user
        // sees that research happened but produced nothing — earlier sessions
        // showed a bare "### Mid-debate Research" with empty body which
        // looked like a rendering bug.
        const trimmedFindings = (findings ?? "").trim();
        const renderedFindings =
          trimmedFindings.length > 0
            ? trimmedFindings
            : "_No new evidence found — the research call returned no content. " +
              "This usually means the model could not verify the disputed claim with the available tools._";
        yield { type: "content", content: `\n### Mid-debate Research\n${renderedFindings}\n` };
        // Only feed real findings back into the exchange logs — empty/placeholder
        // text would bloat context without adding signal.
        if (trimmedFindings.length > 0) {
          for (const log of exchangeLogs.values()) {
            log.push(`[research findings]: ${trimmedFindings}`);
          }
        }
      }

      // ── Coverage extension (defect (b)) ──────────────────────────────────
      //
      // A pinned criterion NO panelist has spoken to in ANY round is a coverage
      // miss, and until now the leader could see it and do nothing about it: in
      // run mttwpmu8ee5b it wrote "chưa có thảo luận nào về đóng gói NuGet" and
      // the debate still ended on its budget with that criterion open, closing
      // with a request the code could not honour ("re-run with an extended round
      // budget"). Every other extension path was shut: auto-remedy and a
      // leader-requested `extendRounds` both need `maxRounds < effectiveCeiling`
      // (so neither can fire at the kind cap), the interactive escalation needs a
      // `respondToQuestion` channel, and all three sit AFTER the stop-break
      // below — so a leader that says "stop" reaches none of them.
      //
      // This runs BEFORE the stop-break for that reason, and is deliberately
      // allowed past the KIND cap (never past ABSOLUTE_MAX_ROUNDS) — the same
      // licence `ESCALATION_EXTEND_ROUNDS` already has, because a bound that
      // stops at the kind cap is a no-op in exactly the configuration that
      // produced the defect. See COVERAGE_EXTEND_ROUNDS for the bound's defence.
      let coverageExtendedThisRound = false;
      const debateWouldEndNow = !evaluation.shouldContinue || round >= maxRounds;
      if (
        debateWouldEndNow &&
        hasPinned &&
        !coverageExtensionUsed &&
        coverageExtensionEnabled() &&
        maxRounds < absoluteMaxRounds()
      ) {
        // C2b fix — `lastRoundOwnDeferred`, not the carried `lastCriteriaDeferred`
        // (see its declaration above): this gate needs THIS round's own verdict.
        const untouched = zeroEngagementCriteria(lastStanceRows, lastRoundOwnDeferred);
        if (untouched.length > 0 && !budgetBlocks("coverage_extension")) {
          coverageExtensionUsed = true;
          coverageExtendedThisRound = true;
          const newMax = Math.min(absoluteMaxRounds(), Math.max(maxRounds, round) + COVERAGE_EXTEND_ROUNDS);
          const granted = newMax - maxRounds;
          maxRounds = newMax;
          const names = untouched.map((i) => shortCriterion(spec.successCriteria[i], 56));
          const noun = names.length === 1 ? "criterion" : "criteria";
          nextTopic = `No panelist has argued these yet — take them head-on: ${names.join("; ")}`;
          yield {
            type: "content",
            content:
              `\n> Leader extending debate by ${granted} round (now ${roundOfCeiling(maxRounds, absoluteMaxRounds())}) — ` +
              `${names.length} pinned ${noun} had zero engagement from the whole panel: ${names.join("; ")}.\n`,
          };
          logger.info("orchestrator", "[council] coverage extension granted", {
            round,
            newMax,
            criteria: names,
          });
        }
      }

      if (!evaluation.shouldContinue && !coverageExtendedThisRound) {
        // B4 escalation site 1 — the leader is declaring the debate done. If
        // pinned criteria are still unmet and we have an interactive channel,
        // ask the user before accepting a partial outcome (the "3/5 → stop,
        // synthesize as if done" gap). An "extend" cancels the stop and runs
        // more rounds; accept/rescope confirm it.
        if (
          config.respondToQuestion &&
          leaderEscalationEnabled() &&
          !escalated &&
          hasPinned &&
          pinnedUnmet > 0 &&
          // Respect the leader's own verdict: if it declared every criterion met,
          // don't second-guess it with the fuzzy per-criterion alignment (which
          // can miss a match and show a false unmet). Escalate only on a genuine
          // stop-with-unmet the leader itself signalled.
          !evaluation.allCriteriaMet &&
          // FC3 — the escalation's only way forward is more rounds; over budget it is not offered.
          // (An auto-accepted escalation shows no card and always concludes, so it needs no gate.)
          (config.autoAcceptEscalation === true || !budgetBlocks("escalation_extension"))
        ) {
          // Deferred criteria are excluded from the open list too — offering to
          // "extend N rounds to close them" is an offer the debate cannot honour.
          const openList = spec.successCriteria
            .filter((_, i) => !aligned[i] && !alignedDeferred[i])
            .map((c) => shortCriterion(c, 56));
          const outcome = yield* escalateStop(roundsSinceProgress >= 2, pinnedUnmet, openList);
          if (outcome === "extend") {
            userExtendedThisRound = true;
            // Fall through — the loop runs the user-granted rounds. Skip the
            // convergence + auto-remedy stop-logic below (both assume a natural
            // stop); the inter-round summary still runs.
          } else {
            break;
          }
        } else {
          yield {
            type: "content",
            content: `\n> Leader decided: debate sufficient at round ${round}.\n`,
          };
          break;
        }
      }

      // Code-side convergence override. When the latest round had ≥80% of
      // pair-turns containing lock phrases ("everything locked", "fully
      // aligned", "ready to proceed"), we end the debate regardless of
      // leader judgment. The leader's per-round slice (-8 turns) sometimes
      // misses cross-pair convergence frequency; this catches it explicitly.
      //
      // Round 1 exit is gated on the leader confirming no unresolved points
      // remain — convergence vocabulary alone at round 1 isn't enough since
      // the skeptic stance may still surface fresh risks late in the round.
      // From round 2 onward, lock ratio alone is sufficient.
      const lastRoundTurns = pairResults.flatMap((pr) => pr.chunks).map((c) => c.text);
      const lockRatio = convergenceRatio(lastRoundTurns);
      const skepticClean = Array.isArray(evaluation.unresolvedPoints) && evaluation.unresolvedPoints.length === 0;
      const canExitEarly = (round >= 2 && lockRatio >= 0.8) || (round === 1 && lockRatio >= 0.8 && skepticClean);
      // A user "extend" at this round's stop boundary overrides a convergence
      // break — the user explicitly asked for more rounds to close open criteria.
      if (canExitEarly && !userExtendedThisRound && !coverageExtendedThisRound) {
        const reason =
          round === 1
            ? `round 1 converged early (lock=${Math.round(lockRatio * 100)}%, no unresolved points)`
            : `${Math.round(lockRatio * 100)}% of round ${round} turns contained lock phrases`;
        yield {
          type: "content",
          content: `\n> Convergence detected: ${reason}. Ending debate to avoid a redundant confirmation round.\n`,
        };
        break;
      }

      // Budget-exhaustion remedy (B4). At the last planned round with ceiling
      // headroom, two triggers extend the debate:
      //   1. the leader explicitly asked (extendRounds > 0), OR
      //   2. auto-remedy — pinned criteria are still unmet AND progress is being
      //      made (a new criterion was met within the last 2 rounds).
      // "Done = all pinned criteria met"; the ceiling is a leader-managed budget,
      // not a give-up at the initial plan. A stuck criterion (no progress for 2
      // rounds) fails the guard so we don't burn the ceiling chasing it — the
      // closing verdict below then escalates it as stuck. Both the absolute
      // ceiling AND the kind cap still apply (leader can't push an
      // implementation_plan cap of 3 to 4).
      const leaderAskedExtend = typeof evaluation.extendRounds === "number" && evaluation.extendRounds > 0;
      const autoRemedy = leaderAutoRemedyEnabled() && autoRemedyWantsExtend(pinnedUnmet, roundsSinceProgress);
      if (
        shouldGrantRoundExtension({
          round,
          maxRounds,
          effectiveCeiling,
          leaderAskedExtend,
          autoRemedy,
          roundsSinceProgress,
        }) &&
        !budgetBlocks("round_extension")
      ) {
        const requested = leaderAskedExtend ? Math.max(1, Math.floor(evaluation.extendRounds as number)) : 1;
        const newMax = Math.min(effectiveCeiling, maxRounds + requested);
        const grantedExtra = newMax - maxRounds;
        if (grantedExtra > 0) {
          const why = leaderAskedExtend
            ? "unresolved points remain"
            : `${pinnedUnmet} pinned criteri${pinnedUnmet === 1 ? "on" : "a"} still unmet`;
          yield {
            type: "content",
            content: `\n> Leader extending debate by ${grantedExtra} round${grantedExtra === 1 ? "" : "s"} (now ${roundOfCeiling(newMax, absoluteMaxRounds())}) — ${why}.\n`,
          };
          maxRounds = newMax;
          // Steer the extra round at the open criteria when auto-remedy fired and
          // the leader set no focus of its own.
          if (autoRemedy && !leaderAskedExtend && !nextTopic) {
            const openList = spec.successCriteria.filter((_, i) => !aligned[i]).map((c) => shortCriterion(c, 48));
            nextTopic = `Close the unmet criteria: ${openList.join("; ")}`;
          }
        }
      }

      // B4 escalation site 2 — the leader wanted to keep going but we're at the
      // last round and auto-remedy couldn't extend (stuck, or the ceiling is
      // reached). Rather than let the loop exit into a diagnostic-only synthesis,
      // ask the user. An "extend" bumps maxRounds so the loop continues; accept/
      // rescope let it exit naturally. `!escalated` already prevents a double-ask
      // if site 1 fired this round.
      if (
        round === maxRounds &&
        config.respondToQuestion &&
        leaderEscalationEnabled() &&
        !escalated &&
        hasPinned &&
        !evaluation.allCriteriaMet &&
        escalationWanted({
          pinnedUnmet,
          stuck: roundsSinceProgress >= 2,
          atCeiling: maxRounds >= effectiveCeiling,
        }) &&
        (config.autoAcceptEscalation === true || !budgetBlocks("escalation_extension"))
      ) {
        const openList = spec.successCriteria.filter((_, i) => !aligned[i]).map((c) => shortCriterion(c, 56));
        yield* escalateStop(roundsSinceProgress >= 2, pinnedUnmet, openList);
      }
    } else {
      yield phaseDone({
        phaseId: evalPhaseId,
        kind: "evaluation",
        label: `Leader evaluation (round ${round})`,
        startedAt: evalStart,
        detail: "evaluation unavailable — continuing",
      });
      // P5 — eval parse failed: still close the round with a done record so the
      // grouped transcript never shows a round stuck "running". Do NOT set
      // leaderReason here — the "eval-unavailable" DECISION_LABEL already conveys
      // it, and a redundant reason line rendered the message twice on the card
      // (observed session dd34c59c63e9).
      yield roundRec("done", { leaderDecision: "eval-unavailable", directive: roundDirective });
      nextTopic = undefined;

      // F2 — final-round eval-unavailable must not silently drop an unmet
      // outcome. The eval failed to parse even after the cross-provider fallback
      // loop, so there is no fresh criteria status; fall back to the last
      // successful round's alignment (lastCriteriaMet), treating an empty history
      // as all-unmet. If this is the last round and we have an interactive
      // channel with criteria still open, consult the user (same B4 escalation)
      // instead of proceeding straight to synthesis. stuck=true: a broken eval
      // gives no progress signal, so the diagnostic frames the criteria as
      // needing evidence/rescope rather than "more debate".
      if (
        round === maxRounds &&
        config.respondToQuestion &&
        leaderEscalationEnabled() &&
        !escalated &&
        spec.successCriteria.length > 0
      ) {
        const unmetIdx = spec.successCriteria
          .map((_, i) => i)
          .filter((i) => lastCriteriaMet[i] !== true && lastCriteriaDeferred[i] !== true);
        if (unmetIdx.length > 0 && (config.autoAcceptEscalation === true || !budgetBlocks("escalation_extension"))) {
          const openList = unmetIdx.map((i) => shortCriterion(spec.successCriteria[i], 56));
          yield* escalateStop(true, unmetIdx.length, openList);
        }
      }
    }

    // Generate inter-round summary
    if (round < maxRounds) {
      const sumPhaseId = `phase:summary-${round}`;
      const sumStart = Date.now();
      yield phaseStart({
        phaseId: sumPhaseId,
        kind: "summary",
        label: `Round ${round} summary`,
      });
      try {
        const allEx = [...exchangeLogs.values()].flat().slice(-6).join("\n\n");
        const { system, prompt } = buildRoundSummaryPrompt(allEx, spec.problemStatement, round, debateLanguage, spec);
        // Round summary is mechanical condensation — drop to "fast" tier on the leader's
        // provider when cost-aware. Fall back to the first participant's model otherwise
        // (matches the pre-cost-aware behavior).
        const summaryModel = pickCouncilTaskModel("round_summary", leaderModelId, costAware);
        runningSummary = yield* tracedGenerate(llm, {
          phase: "summary",
          label: `Summarizing round ${round}`,
          modelId: costAware ? summaryModel : active[0].model,
          system,
          prompt,
          maxTokens: 512,
        });
        const headline = runningSummary
          .split("\n")
          .filter((l) => l.trim())
          .slice(0, 1)
          .join(" ")
          .slice(0, 100);
        yield phaseDone({
          phaseId: sumPhaseId,
          kind: "summary",
          label: `Round ${round} summary`,
          startedAt: sumStart,
          detail: headline,
        });
      } catch (err) {
        // Mechanical condensation (not a leader decision): the prior summary is kept.
        logger.warn("orchestrator", `[council] round ${round} summary failed, skipped`, {
          round,
          error: describeError(err).message,
        });
        yield phaseDone({
          phaseId: sumPhaseId,
          kind: "summary",
          label: `Round ${round} summary`,
          startedAt: sumStart,
          detail: "skipped",
        });
      }
    }

    // C — snapshot the fully-completed round (transcript + summary persisted) so
    // a break before synthesis resumes from round+1 instead of round 1. roundCount
    // was set to `round` at the top of this iteration. Non-fatal on write failure.
    if (config.checkpointDir) {
      await writeDebateCheckpoint(
        config.checkpointDir,
        buildDebateCheckpoint({
          problemStatement: spec.problemStatement,
          roundCount,
          maxRounds,
          exchangeLogs,
          runningSummary,
          researchFindings,
          active,
          archive,
          lastCriteriaMet,
          bestCriteriaMetCount,
          roundsSinceProgress,
          nextTopic,
          savedAt: new Date().toISOString(),
        }),
      );
    }
  }

  // B4 leader remedy: the debate has ended — via leader stop, convergence, or
  // budget exhaustion (after auto-remedy exhausted the ceiling). If pinned
  // criteria remain unmet, the leader emits a visible closing verdict that
  // DIAGNOSES why it stopped and gives an actionable next move, instead of
  // letting synthesis proceed as if the outcome were fully achieved (the "3/5 →
  // stop, synthesize as if done" gap). When the user was consulted (B4
  // escalation) and chose to accept/rescope, the remedy reflects that decision
  // instead of a generic "re-run" shrug.
  if (leaderConductorEnabled() && spec.successCriteria.length > 0) {
    const unmet = spec.successCriteria.filter((_, i) => !lastCriteriaMet[i]);
    if (unmet.length > 0) {
      const atCeiling = maxRounds >= effectiveCeiling;
      const stuck = roundsSinceProgress >= 2;
      const remedy =
        escalation?.action === "accept"
          ? "you accepted these as open — synthesis proceeds with them noted as unresolved."
          : escalation?.action === "rescope"
            ? "you asked to narrow the scope — re-run the council on just these criteria with a tighter problem statement."
            : diagnoseUnmetRemedy({
                stuck,
                atCeiling,
                effectiveCeiling,
                roundsSinceProgress,
                // Only "exhausted" when the extra round was actually spent AND
                // the criteria it targeted are still untouched. C2b fix —
                // `lastRoundOwnDeferred`, not the carried `lastCriteriaDeferred`
                // (see its declaration above): this gate needs the LAST round's
                // own verdict, not whichever round first marked it deferred.
                coverageExhausted:
                  coverageExtensionUsed && zeroEngagementCriteria(lastStanceRows, lastRoundOwnDeferred).length > 0,
              });
      yield {
        type: "council_message" as const,
        councilMessage: {
          kind: "leader" as const,
          phase: "verdict" as const,
          speaker: { role: "Leader", model: leaderModelId },
          text:
            `Debate ended with ${unmet.length} of ${spec.successCriteria.length} criteri` +
            `${unmet.length === 1 ? "on" : "a"} still unmet: ${unmet.map((c) => shortCriterion(c, 56)).join("; ")}. ` +
            `Synthesis notes these as open — ${remedy}`,
        },
      };
    }
  }

  // Compute cumulative evidence density across the WHOLE debate, not just
  // the leader's last per-round evaluation. Citations are concentrated in
  // early rounds (when partners have fresh fact-claims to verify) while
  // late rounds are mostly opinion convergence. Using only the last round's
  // slice (as lastEvidenceDensity does) reports 0.00 even when the debate
  // actually produced [CONFIRMED via …] tags earlier — that's the bug
  // session ea13da132dec hit despite 2 real web_fetch citations.
  // #3 — grounding-verify. S1c: normally already run (once) before the final
  // round evaluation inside the loop; this call covers a debate that ended
  // BEFORE its planned last round (leader stop, convergence, failed rounds),
  // so its rows still reach synthesis. No-op when the pass already ran.
  yield* runGroundingVerifyPass("post");
  const budgetStop = budget?.stop();
  if (budgetStop) {
    yield {
      type: "content",
      content: `\n> Council budget $${budgetStop.budgetUsd.toFixed(2)} exceeded at $${budgetStop.atUsd.toFixed(2)} — skipped optional work (${budgetStop.skipped.join(", ")}); going to synthesis.\n`,
    };
  }

  const fullExchangeText =
    [...exchangeLogs.values()].flat().join("\n\n") + (groundingVerifyText ? `\n\n${groundingVerifyText}` : "");
  const cumulativeDensity = computeEvidenceDensity(fullExchangeText);
  // Prefer cumulative when it exceeds the leader's last-round measurement —
  // we don't want a converged final round (which has fewer fact-claims to
  // tag) to wipe out evidence work done earlier in the debate.
  const finalEvidenceDensity = Math.max(cumulativeDensity, lastEvidenceDensity ?? 0);
  // Count of claims participants explicitly TAGGED ([CONFIRMED]/[REFUTED]/
  // [UNVERIFIED]) across the whole debate. Lets the confidence badge tell
  // "measured 0% grounding" apart from "no tags emitted → not measurable"
  // (session de4bafe5ecb7: substantive debate, zero tags → misleading 0%).
  const finalTaggedClaims = countCitations(fullExchangeText) + countUnverified(fullExchangeText);

  // F9 root fix — `runningSummary` is only produced as an INTER-round summary
  // (`if (round < maxRounds)` above), so a debate that ends on its final/only
  // round, or stops early after round 1, returns an empty summary — and the
  // /ideal research artifacts (research.md, delegations.md) silently lose the
  // whole debate. Generate a real closing summary from the full exchange when
  // none exists; if there were no discussion rounds (openings-only) or the
  // model call fails, fall back to a deterministic synthesis from the
  // participants' positions so the returned state is never emptily summarized.
  if (!runningSummary.trim()) {
    const exchangeTurns = [...exchangeLogs.values()].flat();
    if (exchangeTurns.length > 0) {
      const closeId = "phase:summary-final";
      const closeStart = Date.now();
      yield phaseStart({ phaseId: closeId, kind: "summary", label: "Closing summary" });
      try {
        const { system, prompt } = buildRoundSummaryPrompt(
          exchangeTurns.slice(-6).join("\n\n"),
          spec.problemStatement,
          roundCount,
          debateLanguage,
          spec,
        );
        const summaryModel = pickCouncilTaskModel("round_summary", leaderModelId, costAware);
        runningSummary = yield* tracedGenerate(llm, {
          phase: "summary",
          label: "Summarizing the debate",
          modelId: costAware ? summaryModel : active[0].model,
          system,
          prompt,
          maxTokens: 512,
        });
        yield phaseDone({ phaseId: closeId, kind: "summary", label: "Closing summary", startedAt: closeStart });
      } catch (err) {
        // Falls through to the deterministic summary below.
        logger.warn("orchestrator", "[council] closing summary failed, using the deterministic summary", {
          error: describeError(err).message,
        });
        yield phaseDone({
          phaseId: closeId,
          kind: "summary",
          label: "Closing summary",
          startedAt: closeStart,
          detail: "skipped",
        });
      }
    }
    // Deterministic backstop: openings-only debates (no exchange turns) or a
    // failed/empty closing-summary call still yield a non-empty summary.
    if (!runningSummary.trim()) {
      runningSummary = resolveDebateSummary({ runningSummary, active, archive });
    }
  }

  // C — the debate reached synthesis (normal completion or user-cancel fall-
  // through), so the checkpoint is obsolete. A mid-round THROW never reaches
  // here, leaving the checkpoint for the loop-driver retry / resume path.
  if (config.checkpointDir) {
    await deleteDebateCheckpoint(config.checkpointDir);
  }
  // Drop this run's steering so a later debate in the same process starts clean
  // — a leftover "force convergence" would silently end the NEXT debate at
  // round 1.
  clearCouncilSteer(config.runId);

  return {
    spec,
    exchangeLogs,
    runningSummary,
    roundCount,
    researchFindings,
    active,
    archive,
    finalEvidenceDensity,
    finalTaggedClaims,
    verifiedEvidence,
    groundingVerify: groundingVerifyTrace,
    ...(budgetStop ? { budgetStop } : {}),
    escalation,
    // F1 — expose the last successful round's criteria alignment so the
    // post-debate card can frame an unmet outcome as provisional. Undefined when
    // no round eval ever produced a criteria status (card treats as all-unmet).
    finalCriteriaMet: lastCriteriaMet.length > 0 ? lastCriteriaMet : undefined,
    finalCriteriaDeferred: lastCriteriaDeferred.length > 0 ? lastCriteriaDeferred : undefined,
    // S8 — run receipt inputs. The ledger is snapshotted (not the live object)
    // so a later mutation cannot rewrite what the card already reported.
    panelLedger: panelLedger.snapshot(),
    elapsedMs: Date.now() - debateStartedAt,
    finalStanceRows: lastStanceRows.length > 0 ? lastStanceRows : undefined,
  };
}

/**
 * R1 fix round 1 (M2) — research_need's Context window (first 3,000 chars of
 * the conversation context) minus the parent context the shared block already
 * carries. When the block covers the whole window, a pointer to it; when there
 * is nothing to strip, the window unchanged.
 */
function researchNeedContext(spec: ClarifiedSpec, conversationContext: string): string {
  const window = conversationContext.slice(0, 3000);
  const beyond = contextBeyondBrief(spec, window);
  return beyond || beyond === window ? beyond : "see the Ongoing Task Context above.";
}

export async function* evaluateResearchNeed(
  spec: ClarifiedSpec,
  leaderModelId: string,
  conversationContext: string,
  llm: CouncilLLM,
  costAware = false,
  /** F3 — receives a `research_need` entry when the decision falls back to "research needed". */
  onDegraded?: CouncilDegradedSink,
): AsyncGenerator<StreamChunk, boolean, unknown> {
  try {
    const modelId = pickCouncilTaskModel("research_need", leaderModelId, costAware);
    const raw = yield* tracedGenerate(llm, {
      phase: "evaluate",
      label: "Leader deciding if research is needed",
      modelId,
      // R1 — two system messages (council-brief.ts): the shared block (its
      // Problem / Constraints lines are the topic and constraints that used to
      // open the prompt), then the instructions.
      system: joinCouncilSystem(
        ...buildCouncilSharedParts(spec),
        `You are deciding whether a codebase research phase is needed before a multi-expert discussion.\n` +
          `If the discussion topic requires knowledge of specific files, functions, errors, or configurations in the codebase, answer true.\n` +
          `If the discussion is about general strategy, architecture concepts, or trade-offs that don't need codebase data, answer false.\n` +
          `Output ONLY: {"needsResearch": true/false, "reason": "one sentence"}`,
      ),
      // Fix round 1 (M2): the block already carries the parent context this
      // window starts with; send only the rest, or point at the block.
      prompt: `Context: ${researchNeedContext(spec, conversationContext)}`,
      maxTokens: 256,
    });
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      const parsed = JSON.parse(match[0]) as { needsResearch?: boolean };
      return parsed.needsResearch === true;
    }
    // Same default as the catch below, previously silent.
    const reason = `leader returned no JSON object (${raw.length} chars); defaulting to research`;
    logger.error("orchestrator", `[council] research-need evaluation: ${reason}`, {
      leaderModelId,
      rawHead: raw.slice(0, 160),
    });
    reportDegraded(onDegraded, "research_need", new Error(reason), "recovered");
  } catch (err) {
    // Default to research for safety — but name the failure (council probe:
    // this leader call failed silently on the wrong credential).
    const described = describeError(err);
    logger.error("orchestrator", "[council] research-need evaluation failed, defaulting to research", {
      leaderModelId,
      error: described.message,
      errorCode: described.code,
      errorType: described.type,
      status: described.status,
    });
    reportDegraded(onDegraded, "research_need", err, "recovered");
  }
  return true;
}

async function* evaluateDebate(
  spec: ClarifiedSpec,
  exchangeText: string,
  round: number,
  leaderModelId: string,
  llm: CouncilLLM,
  costAware = false,
  // When set, evaluate with this exact model instead of the cost-tier pick — used
  // by the call-site fallback loop to re-run a round eval on a healthy panel model
  // after the leader's provider rejected the eval payload (Console Go "Upstream
  // request failed" on glm/kimi; observed session dd34c59c63e9).
  modelOverride?: string,
  /** Feature B — resolved council debate language (undefined → English). */
  debateLanguage?: string,
  /**
   * Panel role labels active this round. Threaded so the eval schema can carry
   * per-criterion stances (see buildLeaderEvaluationPrompt) — the data behind
   * the stance matrix and the rail's split sigils, at no extra model call.
   */
  participantRoles?: readonly string[],
  /**
   * Usage sink for the leader's own spend. The leader is billed like any
   * panelist — grading every round is the single largest non-panel cost — so
   * omitting it from the rail's ledger would understate the run. Attributed to
   * the "leader" row rather than to any debater.
   */
  onLeaderUsage?: (usage: CouncilCallUsage, modelUsed: string) => void,
  /**
   * B1 — the leader's own per-criterion verdict from the PREVIOUS round, with the
   * reason it gave. Without this the judge re-derived every criterion from a tail
   * of the transcript each round, so a criterion it had already marked MET could
   * regress once the supporting exchange scrolled out of view.
   */
  priorVerdicts?: readonly LeaderPriorVerdict[],
  /**
   * C2 — this round's item-scoped focus text (`CouncilConfig.perRoundFocus`),
   * when the debate was scoped to argue one item per round. Threaded straight
   * to `buildLeaderEvaluationPrompt`'s own `focus` field.
   */
  itemFocusText?: string,
  /** F3 — told WHY this attempt produced no evaluation (call failure, no JSON, parse failure). */
  onFailure?: (err: unknown) => void,
  /** S1c — validated grounding-verify rows, rendered as the "Verified evidence" section. */
  verifiedEvidence?: string,
  /**
   * Fix round 1, I1 — this is the planned last round. The code-forced
   * mid-debate research on weak density is skipped: no round is left to use
   * its findings, and grounding-verify already acted on the same signal.
   */
  finalRound = false,
): AsyncGenerator<StreamChunk, LeaderEvaluation | null, unknown> {
  try {
    const { system, prompt } = buildLeaderEvaluationPrompt({
      spec,
      exchangeLogs: exchangeText,
      round,
      language: debateLanguage,
      participants: participantRoles,
      priorVerdicts,
      focus: itemFocusText,
      verifiedEvidence,
    });
    const modelId = modelOverride ?? pickCouncilTaskModel("evaluate_round", leaderModelId, costAware);
    const raw = yield* tracedGenerate(llm, {
      phase: "evaluate",
      label: modelOverride
        ? `Leader evaluating round ${round} (fallback: ${modelOverride})`
        : `Leader evaluating round ${round}`,
      modelId,
      system,
      prompt,
      // Raised from 1024: nextRoundFocus is now the FIRST schema field, and the
      // whole eval is parsed by a single JSON.parse that returns null on any
      // truncation — a tight budget could clip the JSON and null the round's
      // outcome. 1536 keeps the focus line + criteria array intact.
      maxTokens: 1536,
      onUsage: onLeaderUsage ? (usage) => onLeaderUsage(usage, modelId) : undefined,
    });
    const jsonStr = extractEvalJson(raw);
    if (jsonStr) {
      const parsed = JSON.parse(jsonStr) as Partial<LeaderEvaluation>;

      const citationCount = countCitations(exchangeText);
      const evidenceDensity = computeEvidenceDensity(exchangeText);
      const disagreementResolved = citationCount;

      let needsResearch = parsed.needsResearch ?? false;
      let researchQuery = parsed.researchQuery;
      if (!needsResearch && !finalRound && round >= 2 && evidenceDensity < 0.3) {
        needsResearch = true;
        researchQuery = `Verify claims from debate round ${round} on: ${spec.problemStatement.slice(0, 80)}`;
      }

      const rawExtend = (parsed as { extendRounds?: unknown }).extendRounds;
      let extendRounds: number | undefined;
      if (typeof rawExtend === "number" && Number.isFinite(rawExtend) && rawExtend > 0) {
        // Hard-cap leader's per-evaluation extension request so a hallucinated
        // 100 doesn't blow past the absolute ceiling check elsewhere.
        extendRounds = Math.min(3, Math.floor(rawExtend));
      }

      return {
        allCriteriaMet: parsed.allCriteriaMet ?? false,
        criteriaStatus: parsed.criteriaStatus ?? [],
        unresolvedPoints: parsed.unresolvedPoints ?? [],
        needsResearch,
        researchQuery,
        shouldContinue: parsed.shouldContinue ?? true,
        reason: parsed.reason ?? "",
        evidenceDensity,
        disagreementResolved,
        extendRounds,
        nextRoundFocus:
          typeof (parsed as { nextRoundFocus?: unknown }).nextRoundFocus === "string" &&
          (parsed as { nextRoundFocus: string }).nextRoundFocus.trim()
            ? (parsed as { nextRoundFocus: string }).nextRoundFocus.trim()
            : undefined,
      };
    }
    // F3a — no JSON object found in the model output. Log a diagnosable snippet
    // (No-Silent-Catch) before falling through to null so eval-unavailable is
    // never a black box — earlier this returned null silently and the only signal
    // was the "evaluation unavailable" round label.
    console.warn(
      `[council] round-${round} eval: no JSON object in output from ${modelOverride ?? leaderModelId} ` +
        `(${raw.length} chars): ${raw.slice(0, 160).replace(/\s+/g, " ")}`,
    );
    onFailure?.(new Error(`no JSON object in evaluation output (${raw.length} chars)`));
  } catch (err) {
    // F3a — parse or generate failure. Log with context instead of swallowing:
    // which model, which round, the message. The debate still continues (returns
    // null → eval-unavailable), but the failure is now diagnosable remotely.
    const { message, ...fields } = describeError(err);
    console.error(`[council] round-${round} eval failed on ${modelOverride ?? leaderModelId}: ${message}`, {
      round,
      ...fields,
      stack: (err as Error)?.stack?.split("\n").slice(0, 3),
    });
    onFailure?.(err);
  }
  return null;
}

/**
 * F3b — robustly extract the leader-evaluation JSON object from a model's raw
 * output. Replaces a greedy `/\{[\s\S]*\}/` match that could swallow prose,
 * multiple objects, or a trailing partial object into an unparseable span.
 *
 * Strategy: strip code fences, then brace-scan and return the LAST fully
 * balanced top-level `{…}` object (the eval schema is emitted last, after any
 * chain-of-thought prose). Returns null only when no balanced object exists.
 * Deterministic, no LLM call. Braces inside string values are rare in the
 * machine-emitted eval payload; a real tokenizer would be overkill here.
 */
export function extractEvalJson(raw: string): string | null {
  if (!raw) return null;
  const unfenced = raw.replace(/```(?:json)?/gi, "").replace(/```/g, "");
  let best: string | null = null;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < unfenced.length; i++) {
    const ch = unfenced[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) best = unfenced.slice(start, i + 1);
      }
    }
  }
  return best;
}

/**
 * Format a speaker list as newline-joined "Name — lens" rows for the composing
 * placeholder (A: live debate preview). Prefers the concrete `focus`, falls back
 * to the one-sentence `lens`, then to bare name. Dedups identical rows so a
 * speaker in multiple pairs renders once. Returns undefined when nothing useful
 * is available so the UI falls back to label-only.
 */
/**
 * Project a leader evaluation's `criteriaStatus` onto the PINNED spec criteria,
 * returning a boolean[] index-aligned to `pinned` (B2/B3). The eval prompt asks
 * for one entry per criterion in order, so index alignment is the primary path;
 * when the model drifts (wrong count/order) we fall back to a case-insensitive
 * substring match either direction. An unmatched criterion carries forward
 * `priorMet[i]` when a prior verdict exists (C2b — see `alignCriteriaField`);
 * with no prior (round 1) it defaults to not-met, so a hallucinated "all met"
 * still never silently marks an untouched criterion done.
 */
export function alignCriteriaMet(
  pinned: string[],
  status: Array<{ criterion?: string; met?: boolean }>,
  priorMet?: readonly boolean[],
): boolean[] {
  return alignCriteriaField(pinned, status, (s) => s?.met === true, priorMet).values;
}

/**
 * Same projection as `alignCriteriaMet`, but for the leader's `deferred` flag —
 * "this criterion is only closable after the debate (code landed / tests run)".
 * An unmatched criterion carries forward `priorDeferred[i]` when a prior exists
 * (C2b); with no prior it defaults to FALSE, since mis-labelling a debatable
 * criterion as deferred would silently retire it from the debate's goals, which
 * is the worse failure.
 */
export function alignCriteriaDeferred(
  pinned: string[],
  status: Array<{ criterion?: string; deferred?: boolean }>,
  priorDeferred?: readonly boolean[],
): boolean[] {
  return alignCriteriaField(pinned, status, (s) => s?.deferred === true, priorDeferred).values;
}

/**
 * B1 — same projection, for the leader's per-criterion `evidence` prose. An
 * unmatched criterion carries forward `priorEvidence[i]` when a prior exists
 * (C2b); with no prior it defaults to "" so a mismatched entry renders "(no
 * reason recorded)" rather than attributing another criterion's reasoning to
 * this one.
 */
export function alignCriteriaEvidence(
  pinned: string[],
  status: Array<{ criterion?: string; evidence?: string }>,
  priorEvidence?: readonly string[],
): string[] {
  return alignCriteriaField(pinned, status, (s) => (typeof s?.evidence === "string" ? s.evidence : ""), priorEvidence)
    .values;
}

/**
 * B1 — assemble the previous round's verdict for the leader's next evaluation.
 * Returns [] when nothing is pinned or no evaluation has landed yet (round 1),
 * which renders as an empty block.
 */
export function buildPriorVerdicts(
  criteria: string[],
  met: readonly boolean[],
  deferred: readonly boolean[],
  evidence: readonly string[],
): LeaderPriorVerdict[] {
  if (criteria.length === 0 || met.length === 0) return [];
  return criteria.map((criterion, i) => ({
    criterion,
    met: met[i] === true,
    deferred: deferred[i] === true,
    evidence: evidence[i] ?? "",
  }));
}

/**
 * C2b — carry-forward for a pinned criterion this round's reply never touched.
 *
 * When the count matches, index alignment is the primary path and every pinned
 * criterion is treated as addressed (unchanged from before C2b) — a leader that
 * reports the right number of entries is assumed to have graded all of them,
 * even a fresh "not met". Only the substring-fallback branch (count mismatch)
 * can produce a true omission, and per-round item scoping (`perRoundFocus`)
 * makes that branch common: a leader asked about item 2 has every reason to
 * report on item 2 alone.
 *
 * On an unmatched criterion: if `prior` holds a value at that index, carry it
 * forward (mark `carried[i] = true`) instead of resetting to `pick(undefined)`.
 * This is a plain copy, never a merge — a carried "met" stays whatever it was
 * (met or unmet) last round, so an unmet criterion can never be upgraded by
 * carrying, and a criterion the leader DID match this round always takes the
 * fresh value (carry never overrides a real match). No prior (round 1, or a
 * caller that omits the argument) behaves exactly as before: `pick(undefined)`.
 */
function alignCriteriaField<T extends { criterion?: string }, V>(
  pinned: string[],
  status: T[],
  pick: (s: T | undefined) => V,
  prior?: readonly V[],
): { values: V[]; carried: boolean[] } {
  const aligned = status.length === pinned.length;
  const carried: boolean[] = [];
  const values = pinned.map((crit, i) => {
    if (aligned) {
      carried.push(false);
      return pick(status[i]);
    }
    const norm = crit.trim().toLowerCase();
    const hit = status.find((s) => {
      const sc = (s.criterion ?? "").trim().toLowerCase();
      return sc.length > 0 && (sc.includes(norm) || norm.includes(sc));
    });
    if (!hit && prior && i < prior.length) {
      carried.push(true);
      return prior[i];
    }
    carried.push(false);
    return pick(hit);
  });
  return { values, carried };
}

/**
 * B5 leader-conductor visibility. Default ON; opt out with
 * MUONROI_LEADER_CONDUCTOR=0 (fallback = pre-B5 behavior, no directive/verdict
 * messages — keeps headless/legacy transcripts unchanged).
 */
export function leaderConductorEnabled(): boolean {
  return process.env.MUONROI_LEADER_CONDUCTOR !== "0";
}

/**
 * B4 leader auto-remedy. When pinned criteria remain unmet at the round budget's
 * end, the leader auto-extends toward them (up to the hard ceiling) instead of
 * stopping at the initial plan — "done = all criteria met", ceiling is a managed
 * budget. Default ON under the conductor; opt out with
 * MUONROI_COUNCIL_AUTO_REMEDY=0 (fallback = only leader-requested extensions).
 */
export function leaderAutoRemedyEnabled(): boolean {
  return leaderConductorEnabled() && process.env.MUONROI_COUNCIL_AUTO_REMEDY !== "0";
}

/**
 * #3 — grounding-verify pass. When a debate ends with weak evidence density
 * (< GROUNDING_VERIFY_THRESHOLD, i.e. debaters barely tagged any [CONFIRMED]/
 * [REFUTED] claims — the common case since each debater is capped at
 * stepCountIs(2)), an isolated explore sub-agent verifies the load-bearing
 * claims against the codebase and emits authoritative tags that raise the
 * density metric council uses for confidence. Default ON when an isolated-task
 * bridge is wired; opt out with MUONROI_COUNCIL_GROUNDING_VERIFY=0.
 */
export function groundingVerifyEnabled(): boolean {
  return process.env.MUONROI_COUNCIL_GROUNDING_VERIFY !== "0";
}

/** Density below which the grounding-verify pass fires (weak grounding). */
const GROUNDING_VERIFY_THRESHOLD = 0.3;

/**
 * #3 — run an isolated explore sub-agent that fact-checks the debate's
 * load-bearing claims and emits `[CONFIRMED via file:line]` / `[REFUTED via …]`
 * tags (the exact shape `countCitations` recognises). Returns the tagged output
 * on success, or "" on any failure (caller only folds it in when it actually
 * raised the citation count).
 */
export async function runGroundingVerify(
  runIsolatedTask: IsolatedTaskRunner,
  model: string,
  problemStatement: string,
  exchangeText: string,
  traceCb: (t: string) => void,
  /**
   * T-obs (fix round 1, M6) — how the verifier ended: "ok" (output returned),
   * "empty" (succeeded, no output) or "failed" (reported failure or threw).
   * Both non-ok cases still return "", so callers that only read the text are
   * unchanged.
   */
  onOutcome?: (outcome: "ok" | "empty" | "failed") => void,
): Promise<string> {
  traceCb(`[grounding-verify] isolated explore sub-agent via ${model}`);
  const claims = exchangeText.length > 6000 ? `${exchangeText.slice(0, 6000)}\n…[truncated]` : exchangeText;
  const prompt =
    `You are grounding-checking a council debate — verify its load-bearing FACTUAL claims against evidence.\n\n` +
    `## Debate question\n${problemStatement}\n\n` +
    `## Debaters' claims\n${claims}\n\n` +
    `## Instructions\n` +
    `Pick the up-to-5 most decision-relevant factual claims and check EACH against THIS repository's code ` +
    `(grep/read files) and web sources if available. For every claim you check, emit exactly one inline tag in ` +
    `this precise format:\n` +
    `  [CONFIRMED via <file:line or URL>] — evidence supports the claim\n` +
    `  [REFUTED via <file:line or URL>] — evidence contradicts the claim\n` +
    `  [UNVERIFIED] — you genuinely could not find evidence\n` +
    `Return a compact "## Grounding Check" list: one line per checked claim, each restating the claim in ≤15 ` +
    `words followed by its tag. Do NOT restate the whole debate or add opinions. Prefer [CONFIRMED]/[REFUTED] ` +
    `with a real citation over [UNVERIFIED].`;
  try {
    const result = await withDeadlineRace(
      () =>
        runIsolatedTask({
          agent: "explore",
          description: `Council grounding-verify: ${problemStatement.slice(0, 50)}`,
          prompt,
          modelId: model,
        }),
      getIsolatedTaskDeadlineMs(),
      "council-grounding-verify",
    );
    if (result.success && result.output?.trim()) {
      onOutcome?.("ok");
      return result.output.trim();
    }
    onOutcome?.(result.success ? "empty" : "failed");
    traceCb(`[grounding-verify] produced nothing: ${result.error ?? "no output"}`);
    return "";
  } catch (err) {
    onOutcome?.("failed");
    traceCb(`[grounding-verify] threw: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}

/**
 * B4: does auto-remedy want to extend the budget this round? True while pinned
 * criteria remain unmet AND progress is still being made (a new criterion was
 * met within the last 2 rounds). A stuck debate (roundsSinceProgress ≥ 2) returns
 * false so the ceiling isn't burned chasing a criterion that isn't moving.
 */
export function autoRemedyWantsExtend(pinnedUnmet: number, roundsSinceProgress: number): boolean {
  return pinnedUnmet > 0 && roundsSinceProgress < 2;
}

/**
 * Defect (b) — coverage extension. Default ON under the conductor; opt out with
 * MUONROI_COUNCIL_COVERAGE_EXTEND=0.
 */
export function coverageExtensionEnabled(): boolean {
  return leaderConductorEnabled() && process.env.MUONROI_COUNCIL_COVERAGE_EXTEND !== "0";
}

/**
 * How many rounds a coverage miss buys. ONE, once per debate.
 *
 * Defence of the bound. Zero engagement is a COVERAGE failure, not an argument
 * deadlock: nobody has taken the criterion yet, so a single directed round is
 * the smallest thing that can change the observation, and it is also the largest
 * thing worth spending. If a whole round aimed squarely at the criterion still
 * ends with every seat null, the panel structurally cannot reach it (wrong
 * lenses, or it is only closable after the debate) and further rounds buy
 * nothing — the same reasoning `autoRemedyWantsExtend` already uses when it
 * refuses to chase a stuck criterion. Capping at one grant per debate also fixes
 * the worst case at exactly +1 round no matter how many criteria are untouched,
 * because the extra round is aimed at all of them at once.
 */
const COVERAGE_EXTEND_ROUNDS = 1;

/**
 * Pinned criteria that NO panelist has spoken to, from the leader's own
 * per-criterion stance map.
 *
 * Conservative by construction, because acting on this spends a round:
 *   - a criterion already met, or marked `deferred` (closable only after the
 *     debate), is never reported — more debate cannot help either one;
 *   - a row with no roster columns is never reported;
 *   - and if the leader emitted NO marks anywhere in the round, nothing is
 *     reported at all. `buildStanceRows` renders both "the leader said nobody
 *     spoke" and "the leader's model omitted the stances field" as an all-null
 *     row; requiring at least one mark somewhere in the round is what separates
 *     evidence of silence from absence of evidence.
 */
export function zeroEngagementCriteria(rows: readonly CouncilStanceRow[], deferred: readonly boolean[]): number[] {
  const leaderGradedStances = rows.some((r) => Object.values(r.stances).some((m) => m !== null));
  if (!leaderGradedStances) return [];
  const out: number[] = [];
  rows.forEach((r, i) => {
    if (r.met || deferred[i] === true) return;
    const marks = Object.values(r.stances);
    if (marks.length === 0) return;
    if (marks.every((m) => m === null)) out.push(i);
  });
  return out;
}

/**
 * B4: the diagnostic closing-remedy line for a debate that ended with unmet
 * pinned criteria — distinguishes a stuck criterion (needs evidence/rescope)
 * from a genuine ceiling hit (needs a higher budget) from an ordinary early
 * stop, so the leader's final word is an actionable next move, not a shrug.
 */
export function diagnoseUnmetRemedy(opts: {
  stuck: boolean;
  atCeiling: boolean;
  effectiveCeiling: number;
  roundsSinceProgress: number;
  /**
   * Defect (b) — the coverage extension has already been spent and criteria are
   * STILL untouched. "Re-run with a bigger budget" is then a lie: a round aimed
   * squarely at them changed nothing, so the panel's lenses do not reach them
   * and only a different panel or a narrower scope can. Optional so existing
   * callers and their pinned strings are unaffected.
   */
  coverageExhausted?: boolean;
}): string {
  if (opts.coverageExhausted) {
    return (
      `no panelist argued these even after a round aimed at them — the panel's lenses do not ` +
      `reach them, so re-run with a stance that owns this ground, or drop them from the criteria.`
    );
  }
  if (opts.stuck) {
    return (
      `these made no progress across the last ${opts.roundsSinceProgress} rounds — ` +
      `they likely need external evidence (research) or a narrower scope, not more debate.`
    );
  }
  if (opts.atCeiling) {
    return (
      `the debate hit its ${opts.effectiveCeiling}-round ceiling with these open — ` +
      `re-run with a higher round budget or split the scope.`
    );
  }
  return `re-run with an extended round budget or a narrower scope to close them.`;
}

/** Extra rounds a user "extend" grants — can push past effectiveCeiling, never past ABSOLUTE_MAX_ROUNDS. */
const ESCALATION_EXTEND_ROUNDS = 2;

/**
 * B4 interactive escalation. When the debate is about to stop with pinned
 * criteria unmet AND auto-remedy can't help (stuck / at ceiling), hand the
 * decision to the user instead of silently synthesizing a partial outcome.
 * Default ON under the conductor; opt out with MUONROI_COUNCIL_ESCALATE=0
 * (fallback = diagnostic closing verdict only, no askcard).
 */
export function leaderEscalationEnabled(): boolean {
  return leaderConductorEnabled() && process.env.MUONROI_COUNCIL_ESCALATE !== "0";
}

/**
 * B4: should we interrupt to ask the user at this stop boundary? True only when
 * pinned criteria remain unmet AND the leader can no longer self-remedy — it is
 * stuck (no progress for ≥2 rounds) or has hit the round ceiling. While progress
 * is still being made under the ceiling, auto-remedy handles it silently and we
 * don't nag the user.
 */
export function escalationWanted(opts: { pinnedUnmet: number; stuck: boolean; atCeiling: boolean }): boolean {
  return opts.pinnedUnmet > 0 && (opts.stuck || opts.atCeiling);
}

/**
 * B4: the three escalation choices. When the debate is already at the absolute
 * safety ceiling, the "extend" option degrades to a disabled-looking accept
 * (label says so) — we never let the user push past ABSOLUTE_MAX_ROUNDS.
 */
export function buildEscalationOptions(unmetCount: number, atAbsoluteMax: boolean): CouncilQuestionOption[] {
  const noun = `${unmetCount} unmet criteri${unmetCount === 1 ? "on" : "a"}`;
  return [
    atAbsoluteMax
      ? {
          label: "Extend (unavailable — at hard ceiling)",
          description: `The debate already reached the ${ABSOLUTE_MAX_ROUNDS}-round safety ceiling; more rounds aren't allowed. Picking this accepts the outcome as-is.`,
          value: "escalate_accept",
          kind: "choice" as const,
        }
      : {
          label: `Extend ${ESCALATION_EXTEND_ROUNDS} more rounds`,
          description: `Push past the round budget to keep working the ${noun}.`,
          value: "escalate_extend",
          kind: "choice" as const,
        },
    {
      label: "Accept as-is",
      description: `Proceed to synthesis with the ${noun} noted as open.`,
      value: "escalate_accept",
      kind: "choice" as const,
    },
    {
      label: "Narrow the scope",
      description: "Stop and re-scope — synthesis notes the open criteria for a narrower follow-up.",
      value: "escalate_rescope",
      kind: "choice" as const,
    },
  ];
}

/**
 * B4: emit the escalation askcard and resolve the user's choice. Yields the
 * council_question chunk (rendered by the same consumer as clarifier/post-debate
 * askcards), awaits the responder, echoes the choice, and returns the decision.
 * `grantedRounds` is pre-computed here (bounded by ABSOLUTE_MAX_ROUNDS) so the
 * caller only mutates loop state. Any unmatched / empty answer is treated as
 * "accept" — never a silent hang.
 */
export async function* runEscalationPrompt(opts: {
  respondToQuestion: QuestionResponder;
  openCriteria: string[];
  pinnedUnmet: number;
  stuck: boolean;
  atAbsoluteMax: boolean;
  currentMax: number;
}): AsyncGenerator<StreamChunk, { action: "extend" | "accept" | "rescope"; grantedRounds: number }, unknown> {
  const { respondToQuestion, openCriteria, pinnedUnmet, stuck, atAbsoluteMax, currentMax } = opts;
  const noun = `${pinnedUnmet} criteri${pinnedUnmet === 1 ? "on" : "a"}`;
  const openList = openCriteria.join("; ");
  const questionId = randomUUID();
  yield {
    type: "council_question" as const,
    content: `**Debate stalled with ${noun} still unmet.**\n> Open: ${openList}`,
    councilQuestion: {
      questionId,
      // Reuse the existing post-debate phase — same askcard renderer, no new UI.
      phase: "post-debate" as const,
      question:
        `The debate reached its ${stuck ? "progress limit" : "round ceiling"} with ${noun} still unmet. ` +
        `How do you want to proceed?`,
      context: `Open criteria: ${openList}`,
      isRequired: false,
      options: buildEscalationOptions(pinnedUnmet, atAbsoluteMax),
      defaultIndex: 0,
    },
  } as StreamChunk;

  let answer = "";
  try {
    answer = (await respondToQuestion(questionId))?.trim() ?? "";
  } catch (err) {
    // A failed responder must not hang or crash the debate — treat as accept and
    // log so a broken UI channel is diagnosable (No-Silent-Catch).
    console.error(`[council] escalation responder failed — accepting outcome as-is: ${(err as Error)?.message}`, {
      questionId,
      stack: (err as Error)?.stack?.split("\n").slice(0, 3),
    });
    answer = "";
  }
  // U1 — consume once, right after the answer settles (success or the
  // caught-error fallback above). Reused by the bare "↳ <choice>" echoes
  // below — this card reuses `phase: "post-debate"` to ride the same UI
  // renderer as the post-debate card, so it is subject to the same
  // duplicate-echo defect (project_askcard_transcript_qa_pairing). The
  // "extend" branch's own line is NOT gated by this — it reports
  // `grantedRounds`/the new round ceiling, information the UI's paired
  // question+answer record does not have, so it is not a literal duplicate.
  const answeredByCard = respondToQuestion.wasAnsweredByCard?.(questionId) ?? false;

  if (answer === "escalate_extend" && !atAbsoluteMax) {
    // `absoluteMaxRounds()` is Infinity inside `/ideal` (user decision: no limits).
    const newMax = Math.min(absoluteMaxRounds(), currentMax + ESCALATION_EXTEND_ROUNDS);
    const grantedRounds = Math.max(0, newMax - currentMax);
    if (grantedRounds > 0) {
      yield {
        type: "content",
        content: `\n> User extended debate by ${grantedRounds} round${grantedRounds === 1 ? "" : "s"} (now ${roundOfCeiling(newMax, absoluteMaxRounds())}) — pushing past the budget to close the open criteria.\n`,
      };
      return { action: "extend", grantedRounds };
    }
    // No headroom left even though the option showed — fall through to accept.
  }
  if (answer === "escalate_rescope") {
    if (!answeredByCard) {
      yield {
        type: "content",
        content: `\n  ↳ Narrow the scope — ending the debate; synthesis will note the open criteria for a re-scoped follow-up.\n`,
      };
    }
    return { action: "rescope", grantedRounds: 0 };
  }
  if (!answeredByCard) {
    yield {
      type: "content",
      content: `\n  ↳ Accepted the current outcome with ${noun} open.\n`,
    };
  }
  return { action: "accept", grantedRounds: 0 };
}

/** One-line criterion label for directive/verdict bodies. */
export function shortCriterion(c: string, max = 64): string {
  const t = c.trim().replace(/\s+/g, " ");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * B5: build the leader's pre-round DIRECTIVE body — the round goal plus the
 * criteria still unmet going into this round. `metSoFar` is the prior round's
 * aligned criteriaMet (empty before round 1 → everything is unmet).
 */
export function buildLeaderDirective(round: number, criteria: string[], metSoFar: boolean[], focus?: string): string {
  const pending = criteria.filter((_, i) => !metSoFar[i]);
  const lines: string[] = [];
  const trimmedFocus = focus?.trim();
  lines.push(
    trimmedFocus
      ? `Focus: ${trimmedFocus}`
      : round === 1
        ? "Establish concrete evidence for every outcome criterion."
        : "Drive the remaining criteria to done.",
  );
  if (pending.length > 0) {
    // One criterion per line (bulleted) rather than a single "; "-joined blob.
    // The joined form produced a ~300-char logical line (5 criteria × ~56 chars)
    // that word-wrapped into a dense, unreadable block overflowing the round-
    // summary card and the leader directive bubble — the "loạn/không rõ ràng"
    // the user reported. A vertical list reads cleanly and wraps per-criterion.
    lines.push(`Unmet (${pending.length}/${criteria.length}):`);
    for (const c of pending) lines.push(`  • ${shortCriterion(c, 72)}`);
  } else {
    lines.push("All criteria met so far — pressure-test the weakest before closing.");
  }
  return lines.join("\n");
}

/**
 * B5: build the leader's post-round VERDICT body — per-criterion ✓/○ against the
 * pinned outcome, the leader's reason, and the focus it hands to the next round.
 */
export function buildLeaderVerdict(criteria: string[], met: boolean[], reason: string, nextFocus?: string): string {
  const metCount = met.filter(Boolean).length;
  const lines: string[] = [`${metCount}/${criteria.length} criteria met — ${reason.trim()}`];
  criteria.forEach((c, i) => {
    lines.push(`${met[i] ? "✓" : "○"} ${shortCriterion(c, 56)}`);
  });
  const nf = nextFocus?.trim();
  if (nf && metCount < criteria.length) lines.push(`→ Next: ${nf}`);
  return lines.join("\n");
}

export function formatSpeakerRoster(list: Array<{ stance?: DebateStance; model: string }>): string | undefined {
  const rows: string[] = [];
  for (const s of list) {
    const name = s.stance?.name ?? s.model;
    const angle = s.stance?.focus?.trim() || s.stance?.lens?.trim();
    const row = angle ? `${name} — ${angle}` : name;
    if (row && !rows.includes(row)) rows.push(row);
  }
  return rows.length > 0 ? rows.join("\n") : undefined;
}

export function countCitations(text: string): number {
  const matches = text.match(/\[(REFUTED|CONFIRMED) via [^\]]+\]/g);
  return matches?.length ?? 0;
}

function countUnverified(text: string): number {
  const matches = text.match(/\[UNVERIFIED[^\]]*\]/g);
  return matches?.length ?? 0;
}

/**
 * Evidence density = verified / (verified + unverified).
 *
 * Previous definition was `citations / total-sentences`, which fundamentally
 * couldn't exceed ~0.05 because most debate sentences are not citable claims
 * (opinions, transitions, questions). Session ea13da132dec hit "Low
 * confidence 0.00" despite having 2 real [CONFIRMED via web_fetch] tags
 * because they were drowned in ~700 sentences of debate prose.
 *
 * New definition only counts claims that participants explicitly FLAGGED as
 * needing evidence — either by verifying them ([CONFIRMED]/[REFUTED]) or by
 * marking them unverified ([UNVERIFIED:…]). This measures how much of the
 * debate's own factual claim-tagging was actually backed up.
 *
 * If participants tagged zero claims, density is 0 — no evidence awareness
 * shown, low confidence is correct. This biases participants (via the
 * EVIDENCE_RULE prompt) to either verify or explicitly mark unverified.
 */
export function computeEvidenceDensity(text: string): number {
  const cited = countCitations(text);
  const unverified = countUnverified(text);
  const totalTagged = cited + unverified;
  if (totalTagged === 0) return 0;
  return cited / totalTagged;
}
