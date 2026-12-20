/**
 * Context-size budgets: when post-turn auto-compaction fires, when in-turn (sub-agent and
 * top-level) compaction fires and how much it keeps verbatim, how much tool output a turn may
 * accumulate, and how many bytes of project instruction files are loaded. Inside an `/ideal` run
 * the absolute (cost) budgets are lifted and only window-relative limits apply.
 */
import { isIdealRunUnlimited } from "./ideal-run-scope.js";
import { loadUserSettings } from "./settings-store.js";

export function isAutoCompactAfterTurnEnabled(): boolean {
  return loadUserSettings().autoCompactAfterTurn ?? true;
}

export function getAutoCompactThresholdPct(): number {
  const val = loadUserSettings().autoCompactThresholdPct;
  if (typeof val === "number" && val >= 0.05 && val <= 0.5) return val;
  return 0.4; // default 40% — Reduced from 25% after session bf58d0f46b51 analysis: 13 compacts in 43min generated 1.3M uncached tokens. Higher threshold = fewer compacts = less compaction overhead. For DeepSeek 128K context: fires at 51K instead of 32K.
}

export function getAutoCompactMinNewTokens(): number {
  const val = loadUserSettings().autoCompactMinNewTokens;
  if (typeof val === "number" && val >= 0 && val <= 200_000) return val;
  return 20_000; // Observed thrash: re-compact after ~14K new tokens (session ff932f8568e8).
}

/**
 * Absolute-token floor for the post-turn auto-compaction trigger, applied as a
 * cap ON TOP of the window-relative threshold: the effective trigger is
 * `min(window × thresholdPct, absoluteFloor)`.
 *
 * Why: the window-relative floor (40% of contextWindow) scales with the model's
 * window. On a large-window model — DeepSeek 256K → 102K, or a 1M model → 400K —
 * a session can accumulate 60–100K+ of DISTINCT, uncached tool-result history
 * that re-bills FRESH on every call and never trips compaction, because it stays
 * under 40% of the huge window (measured: session 47b3a8a546ca carried ~57K of
 * tool-result history for 15 turns at 8% cache on a 256K model, 0 compactions).
 * An explicit absolute bound can limit this cost. Large models default to
 * their window-relative threshold. Preserve the historical bound for small
 * and unknown windows. MUONROI_AUTO_COMPACT_ABS_FLOOR=0 disables the bound.
 */
export function getAutoCompactAbsoluteFloorTokens(contextWindowTokens = 0): number {
  // `/ideal` has no limits (user decision). This floor is an absolute token count
  // chosen for cost ("bounds windows > 200K"), not a property of the model's
  // window, so it is off inside an `/ideal` run. The window-relative trigger
  // (contextWindow × thresholdPct, orchestrator.ts) still applies there.
  if (isIdealRunUnlimited()) return 0;
  const envRaw = process.env.MUONROI_AUTO_COMPACT_ABS_FLOOR;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    // 0 explicitly disables the cap; otherwise clamp to a sane band.
    if (Number.isFinite(n) && n === 0) return 0;
    if (Number.isFinite(n) && n >= 2_000 && n <= 1_000_000) return Math.floor(n);
  }
  const val = loadUserSettings().autoCompactAbsoluteFloorTokens;
  if (typeof val === "number" && val === 0) return 0;
  if (typeof val === "number" && val >= 2_000 && val <= 1_000_000) return Math.floor(val);
  // Large-window sessions default to the relative threshold. An explicitly
  // configured absolute bound still applies when a user prefers shorter history.
  return contextWindowTokens > 200_000 ? 0 : 80_000;
}

/**
 * Per-invocation cap on cumulative tool-output chars inside a `task`
 * sub-agent. See orchestrator/sub-agent-cap.ts for the tiered compression
 * schedule. Env override: MUONROI_SUB_AGENT_BUDGET_CHARS.
 */
/** Codex `project_doc_max_bytes` default (32 KiB). */
export const DEFAULT_PROJECT_DOC_MAX_BYTES = 32 * 1024;

/** See `UserSettings.projectDocMaxBytes`. Invalid values fall back to the default. */
export function getProjectDocMaxBytes(): number {
  const val = loadUserSettings().projectDocMaxBytes;
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) return Math.floor(val);
  return DEFAULT_PROJECT_DOC_MAX_BYTES;
}

/** See `UserSettings.projectDocFallbackFilenames`. Raw list; the loader validates each entry. */
export function getProjectDocFallbackFilenames(): string[] {
  const val = loadUserSettings().projectDocFallbackFilenames;
  if (!Array.isArray(val)) return [];
  return val.filter((v): v is string => typeof v === "string");
}

export function getSubAgentBudgetChars(): number {
  // Workers trim against the visible result history and stop at twice this
  // amount of total served output. /ideal disables both limits.
  if (isIdealRunUnlimited()) return Number.POSITIVE_INFINITY;
  const envRaw = process.env.MUONROI_SUB_AGENT_BUDGET_CHARS;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 20_000 && n <= 5_000_000) return Math.floor(n);
  }
  const val = loadUserSettings().subAgentBudgetChars;
  if (typeof val === "number" && val >= 20_000 && val <= 5_000_000) return Math.floor(val);
  return 240_000;
}

/**
 * Phase B3 — threshold (in chars of cumulative message content) above which
 * the sub-agent `prepareStep` compactor rewrites older tool_result parts
 * into short summary stubs. Below the threshold compaction is a no-op.
 * Env override: MUONROI_SUBAGENT_COMPACT_THRESHOLD_CHARS.
 */
export function getSubAgentCompactThresholdChars(contextWindowTokens?: number): number {
  // Inside an `/ideal` run the absolute 40K-char trigger is a budget (it was
  // lowered from 80K to save money, see below), not a context-window guard. The
  // compactor already takes min(threshold, window × fillRatio × 4), so Infinity
  // leaves exactly the window-relative trigger. With no known window there is
  // nothing else to guard against overflow with, so the absolute value stays.
  if (isIdealRunUnlimited() && typeof contextWindowTokens === "number" && contextWindowTokens > 0) {
    return Number.POSITIVE_INFINITY;
  }
  const envRaw = process.env.MUONROI_SUBAGENT_COMPACT_THRESHOLD_CHARS;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 20_000 && n <= 500_000) return Math.floor(n);
  }
  // Phase C5 — lowered from 80_000 to 40_000 chars. Evidence from session
  // bcf1f0951567: 88 prepareStep iterations grew billed input to 68K *tokens*
  // (~273K char-equivalent), but the chars-based threshold never fired
  // because each tool result is already capped to 32K chars. Lowering the
  // trigger to 40K chars makes compaction fire ~step 30 instead of never —
  // projected peak ~35K tokens, ~$0.085 saved per equivalent session.
  return 40_000;
}

/**
 * Phase B3 — number of trailing tool turns kept verbatim during sub-agent
 * compaction. Each tool turn = one assistant tool-call + one tool message.
 * Env override: MUONROI_SUBAGENT_COMPACT_KEEP_LAST.
 */
export function getSubAgentCompactKeepLast(): number {
  const envRaw = process.env.MUONROI_SUBAGENT_COMPACT_KEEP_LAST;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 1 && n <= 20) return Math.floor(n);
  }
  return 3;
}

/**
 * Phase B4 — threshold (in chars of cumulative message content) above which
 * the top-level `prepareStep` compactor rewrites older tool_result parts
 * into short summary stubs. Higher than the sub-agent default because
 * top-level loops typically carry more useful early context.
 * Env override: MUONROI_TOP_LEVEL_COMPACT_THRESHOLD_CHARS.
 */
/** Optional model-window fraction for in-turn compaction. */
export function getTopLevelCompactWindowFraction(): number | undefined {
  const fraction = Number(process.env.MUONROI_TOP_LEVEL_COMPACT_WINDOW_FRACTION);
  return Number.isFinite(fraction) && fraction >= 0.05 && fraction <= 0.5 ? fraction : undefined;
}

export function getTopLevelCompactThresholdChars(contextWindowTokens?: number): number {
  // Inside `/ideal` only the window-relative part applies (35% of the real
  // window, in chars). The 200K-char absolute cap below is a budget that makes a
  // large-window model compact long before its window is under any pressure.
  if (isIdealRunUnlimited() && contextWindowTokens && contextWindowTokens > 0) {
    return Math.floor(contextWindowTokens * 4 * 0.35);
  }
  const envRaw = process.env.MUONROI_TOP_LEVEL_COMPACT_THRESHOLD_CHARS;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 10_000 && n <= 1_500_000) return Math.floor(n);
  }
  // For small-context models (e.g. DeepSeek 64K), scale threshold proportionally
  // to prevent linear token growth during tool loops. A model with 64K context
  // gets threshold = 64000 * 4 * 0.35 = 89,600 chars (~22K tokens = 35% of window).
  // Use the full model-relative threshold for large context windows.
  if (contextWindowTokens && contextWindowTokens > 0) {
    const configuredFraction = getTopLevelCompactWindowFraction();
    if (configuredFraction !== undefined) return Math.floor(contextWindowTokens * 4 * configuredFraction);
    const dynamicThreshold = Math.floor(contextWindowTokens * 4 * 0.35);
    return contextWindowTokens > 200_000 ? dynamicThreshold : Math.min(200_000, dynamicThreshold);
  }
  return 200_000;
}

/**
 * The context window compaction should plan against for a turn.
 *
 * A sub-session clamps it to 45K tokens regardless of the model's real window
 * (tool-engine.ts) — a budget, not a guard: a 256K model would compact as if it
 * could only hold 45K. Inside an `/ideal` run (user decision: no limits) the real
 * window is used. Normal chat is unchanged.
 */
export function effectiveCompactionWindowTokens(contextWindowTokens: number, isSubSession: boolean): number {
  if (!(contextWindowTokens > 0)) return 0;
  if (isSubSession && !isIdealRunUnlimited()) return Math.min(45_000, contextWindowTokens);
  return contextWindowTokens;
}

/**
 * Compaction hysteresis factor for the top-level loop. Once B4 compaction has
 * fired within a turn, the compacted prefix is FROZEN and only new messages are
 * appended (keeping the provider prompt-cache prefix byte-stable) until the
 * cumulative size grows past `lastTriggerChars * factor` — then it re-compacts.
 *
 * Why: measured on session 1afb2728e67a — a 24-step turn re-ran compaction every
 * step, and each step's sliding keepLast boundary flipped one more tool result
 * verbatim→stub, breaking the cache prefix at that position. 63% of that
 * session's FRESH input came from 5 such compaction-induced cache breaks.
 * Holding the boundary between compactions trades a higher peak input for far
 * fewer cache-break re-bills.
 *
 * Range 1.0–3.0. Default 1.15 (re-compact at +15% growth). `1.0` or env `0`
 * disables hysteresis → legacy per-step compaction.
 * Env override: MUONROI_COMPACT_HYSTERESIS.
 */
export function getTopLevelCompactHysteresis(): number {
  const envRaw = process.env.MUONROI_COMPACT_HYSTERESIS;
  if (envRaw !== undefined && envRaw.trim() !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n === 0) return 1.0; // explicit disable
    if (Number.isFinite(n) && n >= 1.0 && n <= 3.0) return n;
  }
  return 1.15;
}

/**
 * Phase B4 — number of trailing tool turns kept verbatim during top-level
 * compaction. Higher than sub-agent default because top-level agents make
 * decisions across longer horizons.
 * Env override: MUONROI_TOP_LEVEL_COMPACT_KEEP_LAST.
 */
export function getTopLevelCompactKeepLast(contextWindowTokens?: number): number {
  const envRaw = process.env.MUONROI_TOP_LEVEL_COMPACT_KEEP_LAST;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 1 && n <= 30) return Math.floor(n);
  }
  // Small-context models (< 100K tokens) benefit from keeping fewer trailing
  // turns — each verbatim turn with tool results + reasoning tokens costs
  // 5-15K tokens. Reduce from 5 to 3 for small windows.
  if (contextWindowTokens && contextWindowTokens < 100_000) {
    return 3;
  }
  return 5;
}

/**
 * O2 — byte budget for the verbatim tail (last keepLast turns) in top-level B4
 * compaction. The keepLast shrink is otherwise fill-ratio based, so on a
 * large-context model a read-heavy tail stays verbatim at ~50% fill, pinning
 * each tool round at 60-80K input (measured on July-8 sessions). This caps the
 * tail's actual chars, shrinking keepLast further (floor 2) when the kept tool
 * results are large. 0 disables. Env: MUONROI_TOP_LEVEL_COMPACT_TAIL_BUDGET_CHARS.
 */
export function getTopLevelCompactTailBudgetChars(contextWindowTokens?: number): number {
  // Inside `/ideal` only the window-relative part applies (a tail of up to 20% of
  // the real window, in chars). The 50K-char absolute default is a cost budget
  // ("~7K tokens/call saved") that trims the verbatim tail even when the window
  // has room. With no known window there is nothing to size it against: off.
  if (isIdealRunUnlimited()) {
    return contextWindowTokens && contextWindowTokens > 0 ? Math.floor(contextWindowTokens * 4 * 0.2) : 0;
  }
  const envRaw = process.env.MUONROI_TOP_LEVEL_COMPACT_TAIL_BUDGET_CHARS;
  if (envRaw !== undefined && envRaw.trim() !== "") {
    const n = Number(envRaw);
    // 0 = explicit disable; otherwise clamp to a sane floor so a fat-fingered
    // tiny value can't stub away all recent context.
    if (Number.isFinite(n) && n === 0) return 0;
    if (Number.isFinite(n) && n >= 20_000 && n <= 1_000_000) return Math.floor(n);
  }
  // Default 50K chars (~12.5K tokens). Chosen from a deterministic measurement:
  // on a realistic read-heavy turn the keepLast=5 verbatim tail is ~70-100K
  // chars, so a looser budget (e.g. 120K) never bites (no-op). 50K shrinks the
  // effective tail to ~3 turns on heavy turns (matching the sub-agent keepLast
  // default) — ~7K tokens/call saved — while high-value results stay verbatim
  // and light turns (below the 200K compaction threshold) are untouched. For
  // small windows, scale to ~20% of the window so the tail can't dominate.
  if (contextWindowTokens && contextWindowTokens > 0) {
    return Math.min(50_000, Math.floor(contextWindowTokens * 4 * 0.2));
  }
  return 50_000;
}

/**
 * Per-turn cap on cumulative tool-output chars inside the top-level
 * orchestrator agentic loop. Same tiered compression as the sub-agent cap,
 * higher default so single-tool turns are unaffected. Env override:
 * MUONROI_TOP_LEVEL_TOOL_BUDGET_CHARS.
 */
export function getTopLevelToolBudgetChars(maxRounds?: number, contextWindowTokens?: number): number {
  // No budget inside an `/ideal` run (user decision: no limits). The small-window
  // branch below describes itself as a window guard, but the counter it feeds
  // only ever GROWS — compaction removes old results from the model's view and
  // never decrements it — so it trims new results even when the window has room.
  // Fitting the real window is compaction's job (getTopLevelCompactThresholdChars,
  // pre-stream compaction, overflow recovery), all of which stay in force.
  if (isIdealRunUnlimited()) return Number.POSITIVE_INFINITY;
  const envRaw = process.env.MUONROI_TOP_LEVEL_TOOL_BUDGET_CHARS;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 50_000 && n <= 10_000_000) return Math.floor(n);
  }
  const val = loadUserSettings().topLevelToolBudgetChars;
  if (typeof val === "number" && val >= 50_000 && val <= 10_000_000) return Math.floor(val);

  // Dynamically scale default based on maxRounds relative to default base (40)
  const baseRounds = 40;
  const scale = maxRounds && maxRounds > baseRounds ? maxRounds / baseRounds : 1;
  const baseDefault = Math.floor(400_000 * scale);
  // For small-context models (e.g. DeepSeek 64K), scale the budget to 60% of
  // the context window in chars so tiered compression kicks in before the
  // cumulative tool output exceeds what the model can hold in context.
  if (contextWindowTokens && contextWindowTokens > 0 && contextWindowTokens < 200_000) {
    const windowBudget = Math.floor(contextWindowTokens * 4 * 0.6);
    return Math.min(baseDefault, Math.max(50_000, windowBudget));
  }
  return baseDefault;
}
