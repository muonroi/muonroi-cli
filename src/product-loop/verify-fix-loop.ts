/**
 * src/product-loop/verify-fix-loop.ts
 *
 * S4 — verify -> fix -> re-verify inside one sprint.
 *
 * Before this module, a sprint's verification ran exactly once (`sprint-runner.ts`
 * Step 5): a FAIL went straight to judgment, and the NEXT sprint re-planned from
 * scratch instead of fixing the break. Live run `mu54vrme4c87` shipped nothing
 * across two sprints for exactly this reason — a package downgrade the run itself
 * made broke the build, and new projects were never registered in the solution
 * (zero test coverage) — and neither sprint ever attempted a fix.
 *
 * This module is the bounded reviewer->fixer loop, reusing the SAME shape as
 * `plan-adherence-review.ts` (`runIsolatedGuarded`, a round cap, a no-progress
 * key, a `stopReason`) but for the verify floor instead of plan fidelity:
 *
 *   trigger -> fixer turn -> re-run Step 5's OWN verify+floor routine -> repeat
 *
 * `computeVerifyFixTrigger` decides whether a failure is the kind a code fixer
 * can plausibly repair (a build break this run caused, failing tests, zero test
 * coverage, an actionable FAIL/UNKNOWN) versus a failure that must NOT be
 * "fixed" here — the user's own pre-existing, already-broken build. Trying to
 * repair someone else's unrelated breakage is out of scope and would waste a
 * round on something this run did not cause and cannot honestly claim credit
 * for un-breaking.
 *
 * `runVerifyFixLoop` never re-implements the verify+floor logic — the caller
 * (`sprint-runner.ts`) hands in a `runVerifyPass` callback that is the EXACT
 * same generator Step 5 calls for the sprint's first verification, so a
 * re-verify round runs through one code path, never a fork.
 *
 * ## D2 — a cheap deterministic re-check before paying for another full pass
 *
 * A full pass is a verify sub-agent turn (model calls) PLUS the deterministic
 * floor (real build and test commands) — measured live, about 2.5 minutes,
 * with an 87-second build. Most rounds after the first fail again on the SAME
 * deterministic evidence (the build is still broken, or the same tests still
 * fail): paying for the model turn to learn that is waste.
 *
 * When the round's failure is one the deterministic floor alone can speak to
 * (`isCheapRecheckEligible` — a build break or test regression the floor
 * itself found, never a plain model-narrated `verify_verdict` failure or
 * `zero_coverage`/`project_not_registered`, which need more than build/test
 * exit codes to judge), the loop re-runs ONLY the caller's `runFloorRecheck`
 * callback after the fixer — the SAME floor invocation `runVerifyPass` itself
 * uses (see `runDeterministicFloorOnly` in `sprint-runner.ts`), never a forked
 * copy. Still failing the same deterministic way → the round is recorded as
 * `passKind: "cheap"` and the verify sub-agent is never dispatched that round.
 * The floor now passing → falls through to a full pass exactly as before, so
 * the loop's FINAL result always comes from a full pass (or an earlier one,
 * with an honest `passKind: "cheap"` record for the rounds that didn't).
 * `runFloorRecheck` is optional and MUONROI_IDEAL_VERIFY_FIX_CHEAP_RECHECK=0
 * disables it — either way, every round runs a full pass, byte-identical to
 * pre-D2 behaviour.
 *
 * ## D12 — a timed-out fixer's work is not thrown away
 *
 * A fixer edits files in place; `withDeadlineRace` (`utils/llm-deadline.ts`)
 * never cancels the underlying call on a timeout, it only stops AWAITING it —
 * so whatever the fixer already wrote to disk before the deadline fired is
 * still there. Before this, a timeout was terminal: the round was recorded
 * `fixerSuccess: false` and the loop stopped with `stopReason: "error"`
 * without ever looking at whether those partial edits changed anything (live
 * evidence: run `muauw6u93e1c`, sprint 1 round 1 timed out after 60 sub-agent
 * activity events and stopped outright; sprint 2's round 1 cheap re-check had
 * already found the real cause before round 2 timed out the same way). Now a
 * TIMED-OUT fixer gets the SAME D2 cheap re-check (same eligibility rule, same
 * `runFloorRecheck` callback, never a full pass — this round already spent
 * its fixer budget) before the loop decides to continue on a changed failure,
 * stop on `no_progress` for the same one, or stop on the round cap. The
 * round's record keeps BOTH facts: `fixerSuccess: false` / `fixerSummary`
 * still the timeout message, and `failureKeyAfter` / `passKind: "cheap"` from
 * the re-check — never a fabricated `fixerSuccess: true`. Ineligible for the
 * cheap path (e.g. `zero_coverage`), no `runFloorRecheck`, an inconclusive
 * re-check, or the total deadline already spent all fall through to the
 * pre-D12 timeout-stop, unchanged.
 */

import type { StreamChunk } from "../types/index.js";
import { getVerifyFixDeadlineMs, getVerifyFixFixerDeadlineMs, getVerifyFixRoundLimit } from "./verify-fix-config.js";
import { bound, dispatchFixRound, hasFixerCapability, MAX_SUMMARY_CHARS } from "./verify-fix-fixer.js";
import {
  computeFailureKey,
  deriveFailureIdentity,
  isFailureKeyUndecidable,
  verifyOutputOf,
} from "./verify-fix-identity.js";
import { recheckAfterFix, recheckAfterTimeout } from "./verify-fix-recheck.js";
import { computeVerifyFixTrigger } from "./verify-fix-trigger.js";
import type {
  RunVerifyFixLoopArgs,
  VerifyFixLoopEnv,
  VerifyFixLoopResult,
  VerifyFixLoopState,
  VerifyFixRoundContext,
  VerifyFixRoundRecord,
  VerifyFixStopReason,
  VerifyPassOutcome,
} from "./verify-fix-types.js";

export {
  DEFAULT_VERIFY_FIX_DEADLINE_MS,
  DEFAULT_VERIFY_FIX_FIXER_DEADLINE_MS,
  DEFAULT_VERIFY_FIX_ROUNDS,
  getVerifyFixDeadlineMs,
  getVerifyFixFixerDeadlineMs,
  getVerifyFixRoundLimit,
  isCheapRecheckEnabled,
} from "./verify-fix-config.js";
export { buildFixPrompt, isFixerTimeoutFailure } from "./verify-fix-fixer.js";
export {
  computeFailureKey,
  deriveFailureIdentity,
  type FailureIdentity,
  isFailureKeyUndecidable,
} from "./verify-fix-identity.js";
export { isCheapRecheckEligible } from "./verify-fix-recheck.js";
export {
  computeVerifyFixTrigger,
  type VerifyFixSkipReason,
  type VerifyFixTriggerResult,
} from "./verify-fix-trigger.js";
export type {
  FloorRecheckOutcome,
  RunVerifyFixLoopArgs,
  VerifyFixLoopResult,
  VerifyFixRoundRecord,
  VerifyFixStopReason,
  VerifyPassOutcome,
} from "./verify-fix-types.js";

/**
 * The bounded verify -> fix -> re-verify loop. Stops on: pass (the trigger no
 * longer fires), no progress (the same DECIDABLE failure key twice in a row —
 * see `isFailureKeyUndecidable`), the round cap, the total-elapsed deadline,
 * an error (no isolated-task capability, the fixer throws, the fixer reports
 * failure, or re-verification itself throws), or an aborted signal.
 *
 * Never throws — every failure path is converted into `stopReason: "error"`
 * with the failure logged, so a fixer/verify crash never derails the sprint
 * that called this loop.
 */
export async function* runVerifyFixLoop(
  args: RunVerifyFixLoopArgs,
): AsyncGenerator<StreamChunk, VerifyFixLoopResult, unknown> {
  const limit = typeof args.maxRounds === "number" ? args.maxRounds : getVerifyFixRoundLimit();
  const deadlineMs = typeof args.maxTotalMs === "number" ? args.maxTotalMs : getVerifyFixDeadlineMs();
  // D9 — the fixer's own dedicated (smaller) per-call budget; see
  // `getVerifyFixFixerDeadlineMs`'s doc for why the generic isolated-task
  // ceiling is wrong for THIS call site specifically.
  const fixerDeadlineMs = typeof args.maxFixerMs === "number" ? args.maxFixerMs : getVerifyFixFixerDeadlineMs();
  const now = args.nowFn ?? Date.now;
  const loopStartedAt = now();
  const deadlineExceeded = (): boolean => now() - loopStartedAt >= deadlineMs;
  const cur = args.initial;

  const trigger = computeVerifyFixTrigger({
    verifyVerdict: cur.verifyVerdict,
    floorDelta: cur.floorDelta,
    floorChecks: cur.floorChecks,
    recipe: cur.recipeFromVerify,
    verifyOutput: verifyOutputOf(cur.verifyResult),
    structureCheck: cur.structureCheck,
  });

  if (limit <= 0) {
    return {
      enabled: false,
      triggered: trigger.shouldRun,
      skippedReason: trigger.skippedReason,
      rounds: [],
      stopReason: "disabled",
      final: cur,
    };
  }

  if (!trigger.shouldRun) {
    if (trigger.skippedReason === "pre_existing_build_only") {
      yield {
        type: "content",
        content: `\n> [verify-fix] Sprint ${args.sprintN}: build failure is pre-existing (not this run's doing) — skipping the fix loop.\n`,
      };
    }
    return {
      enabled: true,
      triggered: false,
      skippedReason: trigger.skippedReason,
      rounds: [],
      stopReason: "not_triggered",
      final: cur,
    };
  }

  if (!hasFixerCapability(args)) {
    console.error(
      `[verify-fix-loop] sprint ${args.sprintN}: fix loop triggered (${trigger.identity?.reason}) but no isolated-task capability is available — cannot run a fix round`,
    );
    yield {
      type: "content",
      content: `\n> [verify-fix] Sprint ${args.sprintN}: no isolated-task capability — cannot run a fix round.\n`,
    };
    return { enabled: true, triggered: true, rounds: [], stopReason: "error", final: cur };
  }

  const rounds: VerifyFixRoundRecord[] = [];
  // Multi-writer loop state, shared by reference with the round steps (plan: verify-fix-loop-split).
  const st: VerifyFixLoopState = {
    cur,
    rounds,
    previousKey: computeFailureKey(trigger.identity!),
    stopReason: "round_cap",
  };
  const env: VerifyFixLoopEnv = { args, limit, fixerDeadlineMs, now, deadlineExceeded };

  for (let round = 1; round <= limit; round++) {
    if (args.abortSignal?.aborted) {
      st.stopReason = "aborted";
      break;
    }
    if (deadlineExceeded()) {
      yield {
        type: "content",
        content: `\n> [verify-fix] Sprint ${args.sprintN}: total-elapsed deadline reached before round ${round}; stopping.\n`,
      };
      st.stopReason = "deadline";
      break;
    }

    // D2 — measures the whole round (fixer dispatch + its re-check, cheap or
    // full), using the loop's own `nowFn` so tests can inject a clock the
    // same way `deadlineExceeded` already does.
    const roundClockStart = now();

    const identityBefore = deriveFailureIdentity({
      verifyVerdict: st.cur.verifyVerdict,
      floorDelta: st.cur.floorDelta,
      floorChecks: st.cur.floorChecks,
      recipe: st.cur.recipeFromVerify,
      verifyOutput: verifyOutputOf(st.cur.verifyResult),
      structureCheck: st.cur.structureCheck,
    });
    const keyBefore = computeFailureKey(identityBefore);

    const rc: VerifyFixRoundContext = { round, roundClockStart, identityBefore, keyBefore };
    const dispatched = yield* dispatchFixRound(env, st, rc);
    if (dispatched.kind === "stop") break;
    const { fixResult } = dispatched;

    // Checked between the fixer and the re-verify — this is exactly the gap
    // the fix loop introduced: without it, a sprint whose consumer already
    // aborted (or whose deadline already elapsed) would still pay for another
    // full verify+floor pass before the next round-top check ever ran.
    if (args.abortSignal?.aborted || deadlineExceeded()) {
      const reason: VerifyFixStopReason = args.abortSignal?.aborted ? "aborted" : "deadline";
      rounds.push({
        round,
        failureKeyBefore: keyBefore,
        fixerRan: true,
        fixerSuccess: fixResult.success,
        fixerSummary: bound(
          fixResult.success ? (fixResult.output ?? "applied") : (fixResult.error ?? "fix failed"),
          MAX_SUMMARY_CHARS,
        ),
        verifyVerdictAfter: st.cur.verifyVerdict,
        failureKeyAfter: keyBefore,
        passKind: "full",
        roundElapsedMs: now() - roundClockStart,
      });
      st.stopReason = reason;
      break;
    }

    if (!fixResult.success) {
      const fixerSummary = bound(fixResult.error ?? "fix failed", MAX_SUMMARY_CHARS);

      const afterTimeout = yield* recheckAfterTimeout(env, st, rc, fixResult, fixerSummary);
      if (afterTimeout.kind === "stop") break;
      if (afterTimeout.kind === "next-round") continue;

      yield {
        type: "content",
        content: `\n> [verify-fix] Round ${round}: fix task failed: ${fixResult.error ?? "unknown"}; stopping.\n`,
      };
      rounds.push({
        round,
        failureKeyBefore: keyBefore,
        fixerRan: true,
        fixerSuccess: false,
        fixerSummary,
        verifyVerdictAfter: st.cur.verifyVerdict,
        failureKeyAfter: keyBefore,
        passKind: "full",
        roundElapsedMs: now() - roundClockStart,
      });
      st.stopReason = "error";
      break;
    }

    const afterFix = yield* recheckAfterFix(env, st, rc, fixResult);
    if (afterFix.kind === "stop") break;
    if (afterFix.kind === "next-round") continue;

    let next: VerifyPassOutcome;
    try {
      next = yield* args.runVerifyPass(`fix-r${round}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[verify-fix-loop] re-verify threw (sprint ${args.sprintN}, round ${round}): ${message}`, {
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
      rounds.push({
        round,
        failureKeyBefore: keyBefore,
        fixerRan: true,
        fixerSuccess: true,
        fixerSummary: bound(fixResult.output?.trim() || "applied", MAX_SUMMARY_CHARS),
        verifyVerdictAfter: st.cur.verifyVerdict,
        failureKeyAfter: keyBefore,
        passKind: "full",
        roundElapsedMs: now() - roundClockStart,
      });
      st.stopReason = "error";
      break;
    }
    st.cur = next;

    const identityAfter = deriveFailureIdentity({
      verifyVerdict: st.cur.verifyVerdict,
      floorDelta: st.cur.floorDelta,
      floorChecks: st.cur.floorChecks,
      recipe: st.cur.recipeFromVerify,
      verifyOutput: verifyOutputOf(st.cur.verifyResult),
      structureCheck: st.cur.structureCheck,
    });
    const keyAfter = computeFailureKey(identityAfter);
    // A `verify_verdict` identity with an empty errorSet produces the SAME key
    // every round regardless of whether the underlying problem changed (plain
    // narration carries no recognizable error code or test name) — a repeat of
    // it is UNDECIDABLE, not proof of no progress. Recorded on the round so the
    // artifact shows why the no-progress stop did not fire here.
    const undecidable = isFailureKeyUndecidable(identityAfter);
    rounds.push({
      round,
      failureKeyBefore: keyBefore,
      fixerRan: true,
      fixerSuccess: true,
      fixerSummary: bound(fixResult.output?.trim() || "applied", MAX_SUMMARY_CHARS),
      verifyVerdictAfter: st.cur.verifyVerdict,
      failureKeyAfter: keyAfter,
      ...(undecidable ? { noProgressUndecidable: true } : {}),
      passKind: "full",
      roundElapsedMs: now() - roundClockStart,
    });

    const stillTriggered = computeVerifyFixTrigger({
      verifyVerdict: st.cur.verifyVerdict,
      floorDelta: st.cur.floorDelta,
      floorChecks: st.cur.floorChecks,
      recipe: st.cur.recipeFromVerify,
      verifyOutput: verifyOutputOf(st.cur.verifyResult),
      structureCheck: st.cur.structureCheck,
    });
    if (!stillTriggered.shouldRun) {
      yield { type: "content", content: `\n> [verify-fix] Round ${round}: re-verify passed.\n` };
      st.stopReason = "pass";
      break;
    }

    if (!undecidable && keyAfter === st.previousKey) {
      yield {
        type: "content",
        content: `\n> [verify-fix] Round ${round}: no progress — the same failure persists; stopping.\n`,
      };
      st.stopReason = "no_progress";
      break;
    }
    st.previousKey = keyAfter;

    if (round === limit) {
      yield { type: "content", content: `\n> [verify-fix] Round ${round}: round cap reached; stopping.\n` };
      st.stopReason = "round_cap";
    }
  }

  return { enabled: true, triggered: true, rounds, stopReason: st.stopReason, final: st.cur };
}
