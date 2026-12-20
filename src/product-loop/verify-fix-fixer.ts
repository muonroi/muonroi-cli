/**
 * src/product-loop/verify-fix-fixer.ts
 *
 * Run one verify-fix round's fixer: its prompt, the guarded isolated-task
 * dispatch (with the fixer's own deadline and activity observation), the
 * timeout signal a failed dispatch is read for, and the bounded summary text a
 * round record keeps. Split out of `verify-fix-loop.ts` (plan:
 * docs/superpowers/plans/2026-12-20-verify-fix-loop-split.md).
 */

import type { StreamChunk, ToolResult } from "../types/index.js";
import { type IsolatedGuardObservation, runIsolatedGuarded } from "./plan-adherence-review.js";
import { boundTaskText } from "./sprint-plan-artifact.js";
import { type FailureIdentity, verifyOutputOf } from "./verify-fix-identity.js";
import type {
  FixCapableArgs,
  FixDispatchOutcome,
  RunVerifyFixLoopArgs,
  VerifyFixLoopEnv,
  VerifyFixLoopState,
  VerifyFixRoundContext,
} from "./verify-fix-types.js";

export const MAX_SUMMARY_CHARS = 600;
const VERIFY_TAIL_MAX_CHARS = 6000;
const PLAN_MAX_CHARS = 6000;

export function bound(text: string, max: number): string {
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

/** True when the loop can dispatch a fixer at all (narrows `args` for the round steps). */
export function hasFixerCapability(args: RunVerifyFixLoopArgs): args is FixCapableArgs {
  return Boolean(args.runIsolatedTask);
}

/**
 * One round's fixer dispatch: `onRoundStart`, the dispatch chunk, the guarded
 * isolated-task call. Returns the fixer's result, or `stop` after recording the
 * round when the dispatch itself threw.
 */
export async function* dispatchFixRound(
  env: VerifyFixLoopEnv,
  st: VerifyFixLoopState,
  rc: VerifyFixRoundContext,
): AsyncGenerator<StreamChunk, FixDispatchOutcome, unknown> {
  const { args, fixerDeadlineMs, now } = env;
  const { rounds } = st;
  const { round, roundClockStart, identityBefore, keyBefore } = rc;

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
    return { kind: "stop" };
  }
  return { kind: "dispatched", fixResult };
}
