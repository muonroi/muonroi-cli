/** Set token and time budgets for classification and routing calls. */

// Single flat classify ceiling for EVERY model. Harness-measured latency
// (2026-07-15, grok-composer via OAuth, 7 samples) is 1045–1277ms — no tested
// model (agentic balanced OR fast flash) approaches even the legacy 2.5s cap,
// so a tier-scaled timeout was solving a non-existent latency problem: the
// /ideal over-engineering root cause was NOT a timeout abort but grok-composer
// ignoring the terse contract (it emits task-planning prose, never the 8-word
// line → null → fail-open). The ceiling is a pure safety net: a healthy model
// returns in <1.5s, so the headroom only bites a genuinely stuck call. Data-
// driven off measurement, not an identity/tier proxy string.
export const CLASSIFY_TIMEOUT_MS = 8000;
// Absolute wall-clock cap for the WHOLE classify (every candidate AND its
// self-repair). Enforced via a shared deadline passed into attemptClassify, so
// a run of dead/hanging keys — or one legitimately slow reasoning model —
// degrades to fail-open in bounded time. Sized to fit a healthy reasoning fast
// model twice over: deepseek-v4-flash measured 2026-07-15 answers a classify in
// ~2–5s (with a valid key), so 10s leaves room for one candidate + a self-repair
// before the deadline. A dead key ahead of it (auth-fails in ~0.2s) barely eats
// the budget; only a genuinely hanging candidate consumes it.
export const CLASSIFY_TOTAL_BUDGET_MS = 10_000;
// Floor for any single streamText attempt's own timeout, so a nearly-exhausted
// deadline still gives a final candidate a real (if short) chance rather than an
// instant abort.
export const CLASSIFY_MIN_ATTEMPT_MS = 1200;
// Eight comma-separated words now (added <clarity>) — ~20-30 tokens worst case
// ("documentation,balanced,task,report,standard,ecosystem,vietnamese,underspecified").
// 56 keeps headroom without padding (the model still stops after eight words).
export const NONREASONING_MAX_OUTPUT_TOKENS = 56;
export const REASONING_MAX_OUTPUT_TOKENS = 2048;

/**
 * Compute the classify call budget from the resolved model's catalog metadata.
 *
 * TIMEOUT is a flat safety-net ceiling for all models — see CLASSIFY_TIMEOUT_MS.
 * Measurement showed classify latency is provider-independent and well under
 * the ceiling, so keying the timeout off `tier`/`reasoning` added no value and
 * amounted to an identity-proxy soft-hardcode.
 *
 * MAX-OUTPUT scales with REASONING only: a reasoning model burns its output
 * budget on reasoning tokens before any visible text, so it needs the room in
 * tokens; a non-reasoning model emits the 8 words directly. This knob is real —
 * it is the fix for reasoning models routing the verdict into the reasoning
 * channel — and stays decoupled from the (now flat) timeout.
 */
export function classifierBudget(modelInfo: { reasoning?: boolean; tier?: string } | undefined): {
  isReasoning: boolean;
  timeoutMs: number;
  maxOutputTokens: number;
} {
  const isReasoning = modelInfo?.reasoning === true;
  return {
    isReasoning,
    timeoutMs: CLASSIFY_TIMEOUT_MS,
    maxOutputTokens: isReasoning ? REASONING_MAX_OUTPUT_TOKENS : NONREASONING_MAX_OUTPUT_TOKENS,
  };
}
