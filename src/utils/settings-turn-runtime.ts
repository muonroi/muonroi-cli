/**
 * Env-only knobs of a running streaming turn: provider stall / no-progress / first-token watchdogs,
 * the pre-stream ping ceiling, the event-loop block monitor and profiler, automatic stall retries,
 * and live-queue steering. Nothing here reads a settings file.
 */

/**
 * Stall watchdog timeout (ms) for streaming model calls: if the provider sends
 * no stream chunk for this long, the stream is aborted and the error is
 * surfaced as a toast instead of leaving the agent silently frozen. Re-armed on
 * every chunk, so it only fires on genuine stalls (first-chunk or mid-stream),
 * never on an actively-producing stream. Range 10_000–600_000; 0 disables.
 * Default 120_000 (2 min). Env override: MUONROI_PROVIDER_STALL_TIMEOUT_MS.
 */
export function getProviderStallTimeoutMs(): number {
  const envRaw = process.env.MUONROI_PROVIDER_STALL_TIMEOUT_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n === 0) return 0; // explicit disable
    if (Number.isFinite(n) && n >= 10_000 && n <= 600_000) return Math.floor(n);
  }
  return 120_000;
}

/**
 * No-forward-progress watchdog timeout (ms) for streaming model calls. Distinct
 * from the stall watchdog: the stall watchdog re-arms on ANY stream chunk —
 * including a reasoning model's `reasoning-delta` chunks — so a model stuck in an
 * endless chain-of-thought keeps petting it and it NEVER fires (observed live
 * 2026-07-10: a deepseek-v4-flash sub-agent churned reasoning for 30+ min, 1.4M
 * input tokens, ZERO text/tool output, and the 2-min stall watchdog never tripped
 * because reasoning chunks kept arriving). This second watchdog is petted ONLY on
 * REAL forward progress (a text-delta or a tool-call), so a runaway-reasoning /
 * no-output loop is aborted while a legitimately long reasoning burst that DOES
 * eventually emit text/tools survives. Set generously above a normal reasoning
 * burst. Range 30_000–1_800_000; 0 disables. Default 300_000 (5 min). Env
 * override: MUONROI_PROVIDER_PROGRESS_TIMEOUT_MS.
 */
export function getProviderProgressTimeoutMs(): number {
  const envRaw = process.env.MUONROI_PROVIDER_PROGRESS_TIMEOUT_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n === 0) return 0; // explicit disable
    if (Number.isFinite(n) && n >= 30_000 && n <= 1_800_000) return Math.floor(n);
  }
  return 300_000;
}

/**
 * Round 5 (G8 HIGH #2): ceiling (ms) for treating "a provider request is in
 * flight, awaiting its first byte" as turn-watchdog liveness — Claude Code
 * parity, no 120s kill of a MAIN model call that is merely slow to first
 * token (z.ai/glm-4.7 TTFT 10.6-11.4s plus retries has been measured to blow
 * past 120s while still genuinely working; session trace showed `stream_start`
 * land 2m19s after a top-level watchdog kill). `tool-engine.ts` re-pings turn
 * progress on an interval for up to this long while awaiting the first
 * `fullStream` part; past it, pinging stops and the ordinary 120s idle rule
 * applies again as a backstop. This is deliberately well ABOVE
 * `getProviderStallTimeoutMs()` (default 120_000, max 600_000): a genuinely
 * dead provider is expected to be caught by that dedicated, re-promptable
 * stall watchdog (own toast + retry) long before this ceiling matters — this
 * is a backstop for "unusually slow but alive", not the primary guard.
 * Range 500–1_800_000 (the low end exists only so tests can scale the whole
 * watchdog down to fast real timers, matching the convention already used by
 * `MUONROI_COMPACTION_PROPOSER_TIMEOUT_MS`); default 600_000 (10 min). Env
 * override: MUONROI_FIRST_TOKEN_TIMEOUT_MS.
 */
export function getFirstTokenTimeoutMs(): number {
  const envRaw = process.env.MUONROI_FIRST_TOKEN_TIMEOUT_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 500 && n <= 1_800_000) return Math.floor(n);
  }
  return 600_000;
}

/**
 * Round 6 (G8 HIGH A): ceiling (ms) for how long `preStreamPhase`'s periodic
 * turn-progress ping (message-processor.ts) may vouch for a single
 * pre-stream phase. Round 5's ping had NO ceiling — a phase that never
 * settled pinged forever, so a genuinely wedged phase could no longer trip
 * the idle watchdog at all (a regression a refuter caught on round 5's own
 * fix). Past this ceiling, `preStreamPhase` stops pinging — the phase itself
 * is NOT cancelled, only this mechanism's liveness grant for it — and the
 * ordinary idle rule applies again; a `pre-stream.<name>.pingCeiling`
 * breadcrumb records which phase this happened to.
 * Range 500–1_800_000 (low end for fast scaled tests, same convention as the
 * other timeout getters in this file); default 180_000 (3 min). Env
 * override: MUONROI_PRESTREAM_PHASE_MAX_MS.
 */
export function getPrestreamPhaseMaxPingMs(): number {
  const envRaw = process.env.MUONROI_PRESTREAM_PHASE_MAX_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 500 && n <= 1_800_000) return Math.floor(n);
  }
  return 180_000;
}

/**
 * Event-loop block reporting threshold (ms). The monitor
 * (`src/utils/event-loop-monitor.ts`) reports a block when its own tick runs at
 * least this late — evidence that the JS thread was stuck and NO timer could
 * fire, which is why the provider stall watchdogs above cannot see this class
 * of freeze (measured live 2026-07-16: a 304.5s TUI freeze that the 120s stall
 * watchdog only rescued 6.7s AFTER the loop recovered).
 *
 * 2s is well clear of ordinary GC pauses and heavy renders while still catching
 * anything a user would call a freeze. Range 250–60_000; 0 disables.
 * Default 2_000. Env override: MUONROI_LOOP_BLOCK_THRESHOLD_MS.
 */
export function getLoopBlockThresholdMs(): number {
  const envRaw = process.env.MUONROI_LOOP_BLOCK_THRESHOLD_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n === 0) return 0; // explicit disable
    if (Number.isFinite(n) && n >= 250 && n <= 60_000) return Math.floor(n);
  }
  return 2_000;
}

/**
 * Whether to run the rolling CPU profiler (`src/utils/loop-profiler.ts`) so a
 * reported event-loop block comes with the culprit's stack rather than just a
 * duration. OFF by default: continuous V8 sampling costs a little on every
 * session, and this is a diagnostic for a sporadic bug, not a feature. Arm it
 * when hunting a freeze. Env: MUONROI_LOOP_PROFILE=1 (0/unset disables).
 */
export function isLoopProfileEnabled(): boolean {
  const raw = process.env.MUONROI_LOOP_PROFILE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * Number of times to AUTOMATICALLY re-issue a streaming model call after the
 * stall watchdog fires WITHOUT any chunk having arrived (a time-to-first-byte
 * "frozen" stall). Some providers (observed: xai/grok-build-0.1) accept a
 * request then never send the first byte, yet a fresh request goes through —
 * a single dead socket, not a down backend. Re-prompting is gated on
 * zero-chunks-this-attempt so it can NEVER restart a turn that already ran
 * tools or emitted text (that would corrupt/duplicate output — the partial-
 * answer rescue path handles those). Each re-prompt waits a short backoff.
 * Range 0–5; 0 restores the legacy "surface the stall, never retry" behaviour.
 * Default 1. Env override: MUONROI_PROVIDER_STALL_RETRIES.
 */
export function getProviderStallRetries(): number {
  const envRaw = process.env.MUONROI_PROVIDER_STALL_RETRIES;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 0 && n <= 5) return Math.floor(n);
  }
  return 1;
}

/**
 * Live-queue steering: when true, a message typed while a turn is streaming is
 * injected into the running turn at the next prepareStep boundary (as a `user`
 * interjection) instead of waiting for the turn to finish and running as a new
 * turn. When false, the legacy deferred-queue behaviour is preserved (the
 * message runs only after the current turn completes). House convention for a
 * default-true boolean knob: only an explicit "0" disables; unset/blank/any
 * other value = enabled. Env override: MUONROI_STEER_INJECTION.
 */
export function getSteerInjectionEnabled(): boolean {
  return process.env.MUONROI_STEER_INJECTION !== "0";
}
