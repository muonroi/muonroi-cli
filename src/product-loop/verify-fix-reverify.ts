/**
 * src/product-loop/verify-fix-reverify.ts
 *
 * The full re-verify of a verify-fix round: run Step 5's own verify+floor pass
 * again (the caller's `runVerifyPass`, never a fork), record the round, and
 * decide it — pass (the trigger no longer fires), no progress (the same
 * decidable key), the round cap, or a thrown pass. Split out of
 * `verify-fix-loop.ts` (plan: docs/superpowers/plans/2026-12-20-verify-fix-loop-split.md).
 */

import type { StreamChunk, ToolResult } from "../types/index.js";
import { bound, MAX_SUMMARY_CHARS } from "./verify-fix-fixer.js";
import {
  computeFailureKey,
  deriveFailureIdentity,
  isFailureKeyUndecidable,
  verifyOutputOf,
} from "./verify-fix-identity.js";
import { computeVerifyFixTrigger } from "./verify-fix-trigger.js";
import type {
  VerifyFixLoopEnv,
  VerifyFixLoopState,
  VerifyFixRoundContext,
  VerifyFixStepOutcome,
  VerifyPassOutcome,
} from "./verify-fix-types.js";

/**
 * After a successful fixer whose round no cheap re-check settled: one full
 * pass. `stop` on pass / no progress / a thrown pass (all recorded), else
 * `next-round` (the round cap sets `round_cap` on the last round).
 */
export async function* reverifyRound(
  env: VerifyFixLoopEnv,
  st: VerifyFixLoopState,
  rc: VerifyFixRoundContext,
  fixResult: ToolResult,
): AsyncGenerator<StreamChunk, VerifyFixStepOutcome, unknown> {
  const { args, limit, now } = env;
  const { rounds } = st;
  const { round, roundClockStart, keyBefore } = rc;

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
    return { kind: "stop" };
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
    return { kind: "stop" };
  }

  if (!undecidable && keyAfter === st.previousKey) {
    yield {
      type: "content",
      content: `\n> [verify-fix] Round ${round}: no progress — the same failure persists; stopping.\n`,
    };
    st.stopReason = "no_progress";
    return { kind: "stop" };
  }
  st.previousKey = keyAfter;

  if (round === limit) {
    yield { type: "content", content: `\n> [verify-fix] Round ${round}: round cap reached; stopping.\n` };
    st.stopReason = "round_cap";
  }
  return { kind: "next-round" };
}
