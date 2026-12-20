/**
 * src/product-loop/verify-fix-config.ts
 *
 * Read and validate the verify-fix loop's env knobs: the round cap, the total
 * deadline, the fixer's own deadline and the D2 cheap re-check switch. An
 * invalid value is logged and falls back to the default (never coerced to an
 * opt-out). Split out of `verify-fix-loop.ts` (plan:
 * docs/superpowers/plans/2026-12-20-verify-fix-loop-split.md).
 */

/** `MUONROI_IDEAL_VERIFY_FIX_ROUNDS` (integer >= 0) overrides the default. `0` disables the loop. */
export const DEFAULT_VERIFY_FIX_ROUNDS = 2;

/**
 * Reads and validates `MUONROI_IDEAL_VERIFY_FIX_ROUNDS`, mirroring
 * `getNoProgressSprintLimit` in `sprint-progress.ts`: an unset/blank value
 * falls back to the default silently, but an INVALID one (non-numeric,
 * negative, non-integer) is logged and STILL falls back to the default — never
 * silently coerced to 0, which would look like a deliberate opt-out.
 */
export function getVerifyFixRoundLimit(): number {
  const raw = process.env.MUONROI_IDEAL_VERIFY_FIX_ROUNDS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_VERIFY_FIX_ROUNDS;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0 && Number.isInteger(n)) return n;
  console.error(
    `[verify-fix-loop] ignoring MUONROI_IDEAL_VERIFY_FIX_ROUNDS=${JSON.stringify(raw)} (needs an integer >= 0); using ${DEFAULT_VERIFY_FIX_ROUNDS}`,
  );
  return DEFAULT_VERIFY_FIX_ROUNDS;
}

/**
 * `MUONROI_IDEAL_VERIFY_FIX_DEADLINE_MS` — total-elapsed cap on the WHOLE loop
 * (every round's fixer call plus its re-verify), not per round. Default 30
 * minutes: `getIsolatedTaskDeadlineMs()` (`utils/llm-deadline.ts`) already
 * treats 1_800_000ms as the longest a SINGLE isolated sub-agent call is ever
 * allowed to run (its own clamp ceiling); this loop can dispatch several such
 * calls across its rounds, so bounding the whole remediation window to that
 * same ceiling keeps it from silently becoming the longest-running thing in
 * the sprint. `/ideal` otherwise has no limits by design (user decision) — this
 * loop is the one place that decision does not apply, because unlike the
 * sprint's main stages it exists specifically to bound EXTRA, opportunistic
 * work on top of a sprint that already finished verifying.
 */
export const DEFAULT_VERIFY_FIX_DEADLINE_MS = 1_800_000;

/**
 * Reads and validates `MUONROI_IDEAL_VERIFY_FIX_DEADLINE_MS`, mirroring
 * `getVerifyFixRoundLimit`: unset/blank falls back to the default silently; an
 * invalid value (non-numeric, non-positive, non-integer) is logged and STILL
 * falls back to the default. Unlike the rounds env, `0` is not a valid
 * "disable" value here — a zero deadline would mean "never run a round at
 * all", which is what `MUONROI_IDEAL_VERIFY_FIX_ROUNDS=0` is already for.
 */
export function getVerifyFixDeadlineMs(): number {
  const raw = process.env.MUONROI_IDEAL_VERIFY_FIX_DEADLINE_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_VERIFY_FIX_DEADLINE_MS;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0 && Number.isInteger(n)) return n;
  console.error(
    `[verify-fix-loop] ignoring MUONROI_IDEAL_VERIFY_FIX_DEADLINE_MS=${JSON.stringify(raw)} (needs a positive integer ms); using ${DEFAULT_VERIFY_FIX_DEADLINE_MS}`,
  );
  return DEFAULT_VERIFY_FIX_DEADLINE_MS;
}

/**
 * D9 — a dedicated wall-clock budget for the fixer's OWN isolated-task call,
 * smaller than the generic `getIsolatedTaskDeadlineMs()` (15 min /
 * 900_000ms) every OTHER isolated task in this codebase shares.
 *
 * Evidence (live run `mu75rurpf9ec`, sprint 1): `sprints/1-verify-fix.json`
 * round 1 recorded `roundElapsedMs: 900009` and `fixerSummary: "verify-fix-
 * s1-r1 exceeded 900000ms deadline (timeout)"` — the fixer spent the FULL
 * generic ceiling doing nothing this loop could observe. The loop's own
 * `startedAt`/`finishedAt` timestamps span exactly 900011ms, meaning that
 * single call was the ENTIRE measured lifetime of the loop: it never reached
 * a re-verify pass, let alone `getVerifyFixRoundLimit()`'s second round. A
 * bounded "verify -> fix -> re-verify" loop whose round cap a single stuck
 * fixer call can silently override is not the loop `verify-fix-loop.ts` documents
 * itself as being.
 *
 * `plan-adherence-review.ts`'s reviewer/fixer loop shares the SAME generic
 * ceiling per call but has NO total-elapsed deadline of its own (see that
 * module's doc) — bounded only by its round cap, so a slow call there merely
 * costs wall time, never blows through an outer promise. This loop is
 * different: it already promises callers a fixed TOTAL window
 * (`getVerifyFixDeadlineMs()`, default 1_800_000ms/30min) covering EVERY
 * round's fixer call plus its re-verify pass. At the generic 900_000ms
 * ceiling, the default `getVerifyFixRoundLimit()` of 2 rounds could spend the
 * loop's ENTIRE total budget on fixer calls alone (2 x 900_000ms =
 * 1_800_000ms) with zero ms left for either re-verify pass — exactly the
 * failure mode measured above. The fixer needs its own, smaller number here.
 *
 * Default 600_000ms (10 min): at 2 default rounds that reserves at most
 * 1_200_000ms of the 1_800_000ms total for fixer calls, leaving >= 600_000ms
 * for the interleaved re-verify passes — >= 4x the ~150_000ms/2.5min a full
 * verify+floor pass measures per `verify-fix-loop.ts`'s own doc (its D2
 * section), so a legitimately full-length pass is never starved by this
 * choice. Override with `MUONROI_IDEAL_VERIFY_FIX_FIXER_MS`; unset/blank
 * falls back to the default silently, an invalid value (non-numeric,
 * non-positive, non-integer) is logged and still falls back — same
 * discipline as `getVerifyFixDeadlineMs`.
 */
export const DEFAULT_VERIFY_FIX_FIXER_DEADLINE_MS = 600_000;

export function getVerifyFixFixerDeadlineMs(): number {
  const raw = process.env.MUONROI_IDEAL_VERIFY_FIX_FIXER_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_VERIFY_FIX_FIXER_DEADLINE_MS;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0 && Number.isInteger(n)) return n;
  console.error(
    `[verify-fix-loop] ignoring MUONROI_IDEAL_VERIFY_FIX_FIXER_MS=${JSON.stringify(raw)} (needs a positive integer ms); using ${DEFAULT_VERIFY_FIX_FIXER_DEADLINE_MS}`,
  );
  return DEFAULT_VERIFY_FIX_FIXER_DEADLINE_MS;
}

/**
 * D2 — `MUONROI_IDEAL_VERIFY_FIX_CHEAP_RECHECK=0` restores today's
 * always-full behaviour byte-identically: every round runs the complete
 * verify pass (verify sub-agent turn + floor), same as before this feature
 * existed. Default ON, mirroring the other verify-fix env gates' "on unless
 * explicitly disabled" convention.
 */
export function isCheapRecheckEnabled(): boolean {
  const raw = process.env.MUONROI_IDEAL_VERIFY_FIX_CHEAP_RECHECK;
  return raw !== "0";
}
