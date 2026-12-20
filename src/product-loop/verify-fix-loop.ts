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

import type { StreamChunk, ToolResult } from "../types/index.js";
import { type IsolatedGuardObservation, runIsolatedGuarded } from "./plan-adherence-review.js";
import { boundTaskText } from "./sprint-plan-artifact.js";
import {
  getVerifyFixDeadlineMs,
  getVerifyFixFixerDeadlineMs,
  getVerifyFixRoundLimit,
  isCheapRecheckEnabled,
} from "./verify-fix-config.js";
import {
  computeFailureKey,
  deriveFailureIdentity,
  type FailureIdentity,
  isFailureKeyUndecidable,
  verifyOutputOf,
} from "./verify-fix-identity.js";
import { computeVerifyFixTrigger } from "./verify-fix-trigger.js";
import type {
  FloorRecheckOutcome,
  RunVerifyFixLoopArgs,
  VerifyFixLoopResult,
  VerifyFixLoopState,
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
export {
  computeFailureKey,
  deriveFailureIdentity,
  type FailureIdentity,
  isFailureKeyUndecidable,
} from "./verify-fix-identity.js";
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

const MAX_SUMMARY_CHARS = 600;
const VERIFY_TAIL_MAX_CHARS = 6000;
const PLAN_MAX_CHARS = 6000;

function bound(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * D12 — the exact shape `withDeadlineRace` (`utils/llm-deadline.ts`) stamps on
 * a timeout: `` `${label} exceeded ${deadlineMs}ms deadline (timeout)` ``.
 * `runIsolatedGuarded` (`plan-adherence-review.ts`) catches that rejection and
 * returns it as `ToolResult.error` rather than throwing, so a fixer round's
 * `!fixResult.success` branch is where a timeout is actually observed — never
 * a thrown error. Matched by pattern, not a plain `.includes("timeout")`,
 * so a fixer that legitimately reports failure with the word "timeout" in its
 * own prose (e.g. describing a flaky test) is not mistaken for this specific,
 * structured deadline message.
 */
const FIXER_DEADLINE_TIMEOUT_PATTERN = /exceeded \d+ms deadline \(timeout\)/;

/** D12 — see `FIXER_DEADLINE_TIMEOUT_PATTERN`. */
export function isFixerTimeoutFailure(error: string | undefined): boolean {
  return typeof error === "string" && FIXER_DEADLINE_TIMEOUT_PATTERN.test(error);
}

/**
 * The fixer's prompt. New text — no existing prompt in the codebase is
 * reworded to build this. Bounded: a verify tail, the floor's must-fix note
 * (carries the attribution sentence from `describeBuildMustFix`), the failure's
 * own error set, the sprint's still-open tasks, and the approved plan.
 *
 * D12 — added (not reworded) one line asking for small increments and an
 * early stop once a concrete fix is applied. Evidence: both observed live
 * timeouts (run `muauw6u93e1c`, sprints 1 and 2) ran their FULL fixer
 * deadline with dozens of activity events (60, then 48) and no completion —
 * sprint 2's own cheap re-check right before the second timeout had already
 * found the real cause ("the class is internal but used from the test
 * assembly, needs InternalsVisibleTo"), yet the following round still ran out
 * the clock instead of applying that one fix and stopping. Nothing here
 * changes what the fixer is asked to FIX, only how it is asked to work.
 */
export function buildFixPrompt(args: {
  sprintN: number;
  round: number;
  identity: FailureIdentity;
  verifyTail: string;
  mustFix?: string;
  openTasks: string[];
  planSynthesis: string;
}): string {
  const taskLines =
    args.openTasks.length > 0
      ? args.openTasks.map((t, i) => `${i + 1}. ${boundTaskText(t)}`).join("\n")
      : "(no open tasks recorded)";
  const errorLines =
    args.identity.errorSet.length > 0 ? `Errors:\n${args.identity.errorSet.map((e) => `- ${e}`).join("\n")}\n` : "";
  const mustFixBlock = args.mustFix ? `\n=== MUST FIX ===\n${args.mustFix}\n` : "";
  return (
    `Sprint ${args.sprintN}'s verification FAILED (fix round ${args.round}). Fix the underlying problem by ` +
    `editing the code — do not narrate or re-plan.\n\n` +
    `Work in small, concrete edits. As soon as you have applied a complete fix for the ` +
    `failure below, STOP — do not keep exploring, refactoring, or making further changes.\n\n` +
    `=== FAILURE ===\n` +
    `Condition: ${args.identity.failedCondition}\n` +
    `Reason: ${args.identity.reason}\n` +
    errorLines +
    mustFixBlock +
    `\n=== VERIFY OUTPUT (tail) ===\n${args.verifyTail.slice(-VERIFY_TAIL_MAX_CHARS)}\n` +
    `\n=== OPEN SPRINT TASKS ===\n${taskLines}\n` +
    `\n=== APPROVED PLAN (for reference) ===\n${args.planSynthesis.slice(0, PLAN_MAX_CHARS)}\n`
  );
}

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

  if (!args.runIsolatedTask) {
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

    try {
      args.onRoundStart?.(round);
    } catch (err) {
      console.error(
        `[verify-fix-loop] onRoundStart callback threw (sprint ${args.sprintN}, round ${round}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    yield {
      type: "content",
      content: `\n> [verify-fix] Round ${round}: dispatching a fix for sprint ${args.sprintN} (${identityBefore.reason})…\n`,
    };

    // D9 — filled in as the fixer's isolated task reports per-tool activity;
    // read AFTER the call settles so a timeout's error message can say WHAT
    // was last observed, not only how long the call ran.
    const fixObservation: IsolatedGuardObservation = { events: 0, lastEventAtMs: null };
    let fixResult: ToolResult;
    try {
      fixResult = await runIsolatedGuarded(
        args.runIsolatedTask,
        {
          agent: "general",
          description: `Sprint ${args.sprintN} verify-fix (round ${round})`,
          prompt: buildFixPrompt({
            sprintN: args.sprintN,
            round,
            identity: identityBefore,
            verifyTail: verifyOutputOf(st.cur.verifyResult),
            mustFix: st.cur.floorMustFixNote,
            openTasks: args.openTasks,
            planSynthesis: args.planSynthesis,
          }),
          modelId: args.fixModelId,
        },
        `verify-fix-s${args.sprintN}-r${round}`,
        { deadlineMs: fixerDeadlineMs, abortSignal: args.abortSignal, observation: fixObservation },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[verify-fix-loop] fixer threw (sprint ${args.sprintN}, round ${round}): ${message}`, {
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
      rounds.push({
        round,
        failureKeyBefore: keyBefore,
        fixerRan: true,
        fixerSuccess: false,
        fixerSummary: bound(message, MAX_SUMMARY_CHARS),
        verifyVerdictAfter: st.cur.verifyVerdict,
        failureKeyAfter: keyBefore,
        passKind: "full",
        roundElapsedMs: now() - roundClockStart,
      });
      st.stopReason = "error";
      break;
    }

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
              ...cur,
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
              break;
            }
            st.previousKey = cheapKey;

            if (round === limit) {
              yield { type: "content", content: `\n> [verify-fix] Round ${round}: round cap reached; stopping.\n` };
              st.stopReason = "round_cap";
            }
            continue;
          }
          // The floor no longer fails deterministically even though the fixer
          // itself reported a timeout — inconclusive from the cheap path
          // alone (only a full pass can confirm coverage/structure/the whole
          // picture, and this round already spent its fixer budget on the
          // timeout), so fall through to the ordinary timeout-stop below
          // rather than fabricating a pass.
        }
        // `cheap === undefined` or `!cheap.ranOk` — inconclusive; fall through
        // to the ordinary timeout-stop below rather than guessing.
      }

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
            ...cur,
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
            break;
          }
          st.previousKey = cheapKey;

          if (round === limit) {
            yield { type: "content", content: `\n> [verify-fix] Round ${round}: round cap reached; stopping.\n` };
            st.stopReason = "round_cap";
          }
          continue;
        }
        // The floor now passes — fall through to the full pass below so the
        // sub-agent gets to confirm the whole picture (coverage, structure,
        // its own opinion), exactly as before D2.
      }
      // `cheap === undefined` or `!cheap.ranOk` — inconclusive; fall through
      // to the full pass rather than guessing from stale evidence.
    }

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
