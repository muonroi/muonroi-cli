/**
 * src/product-loop/verify-fix-recheck.ts
 *
 * The verify-fix loop's cheap deterministic floor re-check: which failures the
 * floor alone can speak to, and the two places a round runs it — after a fixer
 * timeout (D12) and after a successful fixer, before paying for a full verify
 * pass (D2). Folds the fresh floor evidence into the loop state and decides the
 * round (stop / next round / fall through). Split out of `verify-fix-loop.ts`
 * (plan: docs/superpowers/plans/2026-12-20-verify-fix-loop-split.md).
 */

import type { StreamChunk, ToolResult } from "../types/index.js";
import { isCheapRecheckEnabled } from "./verify-fix-config.js";
import { bound, isFixerTimeoutFailure, MAX_SUMMARY_CHARS } from "./verify-fix-fixer.js";
import {
  computeFailureKey,
  deriveFailureIdentity,
  type FailureIdentity,
  verifyOutputOf,
} from "./verify-fix-identity.js";
import type {
  FloorRecheckOutcome,
  VerifyFixLoopEnv,
  VerifyFixLoopState,
  VerifyFixRoundContext,
  VerifyFixStepOutcome,
} from "./verify-fix-types.js";

/**
 * D2 — the failure reasons the deterministic floor ALONE can re-confirm or
 * refute: a build break or test failure the floor itself attributed. Every
 * other reason needs more than the floor's exit codes to judge —
 * `zero_coverage` needs the verify sub-agent's own recipe/coverage read,
 * `project_not_registered` needs the structure check (not run by the cheap
 * recheck), and a plain `verify_verdict` failure IS the sub-agent's own
 * narration, which by definition only the sub-agent can re-confirm. A
 * combined identity (`withStructureViolation`'s `+project_not_registered`
 * suffix) is deliberately excluded too — an exact-string match, not a prefix
 * check, so a build fix that leaves a registration violation unresolved
 * still gets a full pass to re-evaluate the whole picture.
 */
const CHEAP_RECHECK_REASONS: ReadonlySet<string> = new Set([
  "build_run_introduced",
  "build_unattributable",
  "test_regression",
  "test_unattributable",
  "test_absolute_no_baseline",
  "no_tests_executed",
]);

/** D2 — see `CHEAP_RECHECK_REASONS`. */
export function isCheapRecheckEligible(identity: FailureIdentity): boolean {
  return identity.failedCondition === "engineering_floor" && CHEAP_RECHECK_REASONS.has(identity.reason);
}

/**
 * D12 — after a fixer TIMEOUT: re-check the floor before giving up on the round.
 * `next-round` / `stop` when the re-check decided the round (recorded), else
 * `fall-through` to the caller's ordinary timeout-stop.
 */
export async function* recheckAfterTimeout(
  env: VerifyFixLoopEnv,
  st: VerifyFixLoopState,
  rc: VerifyFixRoundContext,
  fixResult: ToolResult,
  fixerSummary: string,
): AsyncGenerator<StreamChunk, VerifyFixStepOutcome, unknown> {
  const { args, limit, now, deadlineExceeded } = env;
  const { rounds } = st;
  const { round, roundClockStart, identityBefore, keyBefore } = rc;

  // D12 — a fixer edits files in place: `withDeadlineRace` (`utils/
  // llm-deadline.ts`) never cancels the underlying call on a timeout, it
  // only stops AWAITING it, so whatever the fixer already wrote to disk
  // before the deadline fired is still there. Treating every timeout as a
  // dead end throws that work away without ever looking at it. Re-run the
  // SAME cheap deterministic floor re-check D2 already uses (never a full
  // pass — this round already spent its fixer budget) so the loop can see
  // whether the timeout's partial edits actually changed the failure
  // before deciding to continue, stop on no-progress, or stop on the
  // round cap. Gated exactly like D2's own cheap path (same eligibility,
  // same enable flag, same `runFloorRecheck` callback) plus a fresh
  // deadline check, since this round already spent time waiting on the
  // fixer.
  const timedOut = isFixerTimeoutFailure(fixResult.error);
  const runFloorRecheck = args.runFloorRecheck;
  const canRecheckAfterTimeout =
    timedOut &&
    isCheapRecheckEnabled() &&
    runFloorRecheck !== undefined &&
    isCheapRecheckEligible(identityBefore) &&
    !deadlineExceeded();

  if (canRecheckAfterTimeout && runFloorRecheck !== undefined) {
    yield {
      type: "content",
      content: `\n> [verify-fix] Round ${round}: fixer timed out; re-checking the deterministic floor before deciding.\n`,
    };
    let cheap: FloorRecheckOutcome | undefined;
    try {
      cheap = await runFloorRecheck(`fix-r${round}-timeout-recheck`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[verify-fix-loop] post-timeout floor re-check threw (sprint ${args.sprintN}, round ${round}): ${message}`,
        { stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined },
      );
      cheap = undefined;
    }

    if (cheap?.ranOk) {
      const cheapIdentity = deriveFailureIdentity({
        verifyVerdict: st.cur.verifyVerdict,
        floorDelta: cheap.floorDelta,
        floorChecks: cheap.floorChecks,
        recipe: st.cur.recipeFromVerify,
        verifyOutput: verifyOutputOf(st.cur.verifyResult),
        structureCheck: st.cur.structureCheck,
      });
      if (cheapIdentity.failedCondition === "engineering_floor") {
        st.cur = {
          ...st.cur,
          floorDelta: cheap.floorDelta,
          floorChecks: cheap.floorChecks,
          floorMustFixNote: cheap.floorMustFixNote ?? st.cur.floorMustFixNote,
        };
        const cheapKey = computeFailureKey(cheapIdentity);
        // D12 — the round keeps its timeout reason (`fixerSuccess: false`,
        // `fixerSummary` still the timeout message) AND gains the
        // re-check's outcome (`failureKeyAfter`, `passKind: "cheap"`), so
        // a reader can see "timed out, but the failure changed/did not
        // change" instead of a bare failed round.
        rounds.push({
          round,
          failureKeyBefore: keyBefore,
          fixerRan: true,
          fixerSuccess: false,
          fixerSummary,
          verifyVerdictAfter: st.cur.verifyVerdict,
          failureKeyAfter: cheapKey,
          passKind: "cheap",
          roundElapsedMs: now() - roundClockStart,
        });
        yield {
          type: "content",
          content: `\n> [verify-fix] Round ${round}: cheap re-check after the timeout — the deterministic floor still fails; skipping the verify sub-agent turn this round.\n`,
        };

        if (cheapKey === st.previousKey) {
          yield {
            type: "content",
            content: `\n> [verify-fix] Round ${round}: no progress after the timeout — the same failure persists; stopping.\n`,
          };
          st.stopReason = "no_progress";
          return { kind: "stop" };
        }
        st.previousKey = cheapKey;

        if (round === limit) {
          yield { type: "content", content: `\n> [verify-fix] Round ${round}: round cap reached; stopping.\n` };
          st.stopReason = "round_cap";
        }
        return { kind: "next-round" };
      }
      // The floor no longer fails deterministically even though the fixer
      // itself reported a timeout — inconclusive from the cheap path
      // alone (only a full pass can confirm coverage/structure/the whole
      // picture, and this round already spent its fixer budget on the
      // timeout), so fall through to the caller's ordinary timeout-stop
      // rather than fabricating a pass.
    }
    // `cheap === undefined` or `!cheap.ranOk` — inconclusive; fall through
    // to the caller's ordinary timeout-stop rather than guessing.
  }
  return { kind: "fall-through" };
}

/**
 * D2 — after a successful fixer: re-check the floor before paying for a full
 * pass. `next-round` / `stop` when the floor still fails (round recorded as
 * cheap), else `fall-through` to the full re-verify.
 */
export async function* recheckAfterFix(
  env: VerifyFixLoopEnv,
  st: VerifyFixLoopState,
  rc: VerifyFixRoundContext,
  fixResult: ToolResult,
): AsyncGenerator<StreamChunk, VerifyFixStepOutcome, unknown> {
  const { args, limit, now } = env;
  const { rounds } = st;
  const { round, roundClockStart, identityBefore, keyBefore } = rc;

  // D2 — a cheap deterministic re-check, run BEFORE paying for a full
  // verify pass, but only when this round's failure is one the floor alone
  // can speak to (see `isCheapRecheckEligible`). `runFloorRecheck` reuses
  // the SAME floor invocation `runVerifyPass` calls internally — see
  // `runDeterministicFloorOnly` in `sprint-runner.ts` — so this never forks
  // the floor logic; it only decides whether to also pay for a sub-agent
  // turn this round.
  const runFloorRecheck = args.runFloorRecheck;
  const cheapRecheckEligible =
    isCheapRecheckEnabled() && runFloorRecheck !== undefined && isCheapRecheckEligible(identityBefore);
  if (cheapRecheckEligible && runFloorRecheck !== undefined) {
    let cheap: FloorRecheckOutcome | undefined;
    try {
      cheap = await runFloorRecheck(`fix-r${round}-recheck`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[verify-fix-loop] cheap floor re-check threw (sprint ${args.sprintN}, round ${round}): ${message}`,
        { stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined },
      );
      cheap = undefined;
    }

    if (cheap?.ranOk) {
      const cheapIdentity = deriveFailureIdentity({
        verifyVerdict: st.cur.verifyVerdict,
        floorDelta: cheap.floorDelta,
        floorChecks: cheap.floorChecks,
        recipe: st.cur.recipeFromVerify,
        verifyOutput: verifyOutputOf(st.cur.verifyResult),
        structureCheck: st.cur.structureCheck,
      });
      if (cheapIdentity.failedCondition === "engineering_floor") {
        // Still failing the exact same deterministic way (or a different
        // one) — fold the fresh floor evidence into `cur` so the NEXT
        // round's prompt and identity are grounded in what actually just
        // ran, without fabricating a verify sub-agent verdict this round
        // never asked for.
        st.cur = {
          ...st.cur,
          floorDelta: cheap.floorDelta,
          floorChecks: cheap.floorChecks,
          // Folded with the checks, never separately: a record that describes a
          // different pass than `floorChecks` came from is worse than none.
          floorDetail: cheap.floorDetail ?? st.cur.floorDetail,
          floorMustFixNote: cheap.floorMustFixNote ?? st.cur.floorMustFixNote,
        };
        const cheapKey = computeFailureKey(cheapIdentity);
        rounds.push({
          round,
          failureKeyBefore: keyBefore,
          fixerRan: true,
          fixerSuccess: true,
          fixerSummary: bound(fixResult.output?.trim() || "applied", MAX_SUMMARY_CHARS),
          verifyVerdictAfter: st.cur.verifyVerdict,
          failureKeyAfter: cheapKey,
          passKind: "cheap",
          roundElapsedMs: now() - roundClockStart,
        });
        yield {
          type: "content",
          content: `\n> [verify-fix] Round ${round}: cheap re-check — the deterministic floor still fails; skipping the verify sub-agent turn this round.\n`,
        };

        if (cheapKey === st.previousKey) {
          yield {
            type: "content",
            content: `\n> [verify-fix] Round ${round}: no progress — the same failure persists; stopping.\n`,
          };
          st.stopReason = "no_progress";
          return { kind: "stop" };
        }
        st.previousKey = cheapKey;

        if (round === limit) {
          yield { type: "content", content: `\n> [verify-fix] Round ${round}: round cap reached; stopping.\n` };
          st.stopReason = "round_cap";
        }
        return { kind: "next-round" };
      }
      // The floor now passes — fall through to the full pass (reverifyRound) so the
      // sub-agent gets to confirm the whole picture (coverage, structure,
      // its own opinion), exactly as before D2.
    }
    // `cheap === undefined` or `!cheap.ranOk` — inconclusive; fall through
    // to the full pass rather than guessing from stale evidence.
  }
  return { kind: "fall-through" };
}
