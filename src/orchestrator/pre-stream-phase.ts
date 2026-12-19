// One job: bracket one pre-stream phase of a user turn with durable
// `pre-stream.<name>.start/.end` breadcrumbs while keeping the top-level turn
// watchdog alive for its duration. Moved unchanged from message-processor.ts,
// which re-exports `preStreamPhase`.

import { breadcrumb } from "../council/crash-breadcrumb.js";
import { getPrestreamPhaseMaxPingMs } from "../utils/settings";
import { startPeriodicTurnProgressPing } from "./turn-progress.js";

/**
 * Durable phase breadcrumb for the pre-stream path (everything in `run()`
 * before the first provider request — see `turn-progress.ts`'s
 * `pingTurnProgress`, which only fires once `executeToolEngine` is about to
 * call `streamText`). Nothing in this window emits a chunk, so the top-level
 * turn watchdog's 120s idle budget covers it as one opaque block: session
 * 1e9db4d68da0 hit exactly this — a watchdog kill with ZERO interaction_logs
 * / call_accounting rows anywhere in the window, so no evidence said WHICH
 * pre-stream await hung.
 *
 * Writes a `pre-stream.<name>.start` / `pre-stream.<name>.end` pair via the
 * existing crash-breadcrumb trail (`~/.muonroi-cli/council-breadcrumbs.jsonl`,
 * sync `fs.appendFileSync` — survives a watchdog abort because it is written
 * BEFORE `fn()` settles, not after). If a phase hangs, its `.start` has no
 * matching `.end` — the orchestrator's watchdog catch reads exactly that (see
 * `getLastOpenPhase(this.session?.id)` in orchestrator.ts) to attribute the
 * hang to a phase name in the `error` interaction_log row.
 *
 * `sessionId` is what makes that attribution safe under nesting: it is stamped
 * on every line, and the tracker keeps one open-phase set PER SESSION, so a
 * forked sub-session running its own phases concurrently cannot shadow the
 * parent's. Always pass the session that OWNS the phase, never a child's.
 *
 * Round 5 (G8 HIGH #1): ALSO keeps the top-level turn watchdog alive for the
 * phase's whole duration via `startPeriodicTurnProgressPing` — every phase
 * that runs through this wrapper (hooks, PIL classify, samrGuidance, flowGate,
 * the G9 relatedness classifier, and any future addition) automatically stops
 * starving the watchdog, without a per-call-site change. This is a
 * DELIBERATE, structural fix over round 4's one-off `compaction.ts` fix,
 * which only pinged ITS OWN caller and left every other phase unpinged.
 *
 * Round 6 (G8 HIGH A): the ping is bounded by `getPrestreamPhaseMaxPingMs()`
 * (default 180s) — round 5's unbounded version pinged forever for a phase
 * that never settles, which regressed the ORIGINAL "a genuinely wedged setup
 * phase still fires" guarantee (see `turn-progress.ts`'s doc comment). Past
 * the ceiling this stops pinging (the phase keeps running; the idle rule
 * applies again) and writes a `pre-stream.<name>.pingCeiling` breadcrumb
 * naming the phase, for the same `getLastOpenPhase` attribution path this
 * function's `.start`/`.end` pair already feeds.
 */
export function preStreamPhase<T>(name: string, sessionId: string | undefined, fn: () => Promise<T>): Promise<T> {
  breadcrumb(`pre-stream.${name}.start`, { sessionId });
  const maxPingMs = getPrestreamPhaseMaxPingMs();
  const stopPing = startPeriodicTurnProgressPing({
    maxMs: maxPingMs,
    onCeiling: () => {
      breadcrumb(`pre-stream.${name}.pingCeiling`, { sessionId, maxMs: maxPingMs });
    },
  });
  return fn().then(
    (v) => {
      stopPing();
      breadcrumb(`pre-stream.${name}.end`, { sessionId });
      return v;
    },
    (err) => {
      stopPing();
      breadcrumb(`pre-stream.${name}.end`, {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    },
  );
}
