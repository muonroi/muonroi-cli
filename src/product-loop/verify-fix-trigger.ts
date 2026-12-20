/**
 * src/product-loop/verify-fix-trigger.ts
 *
 * Decide whether a sprint's verify failure is one a code fixer can plausibly
 * repair (start the verify-fix loop), or one it must not touch (the user's own
 * pre-existing build break, an un-runnable gate). Split out of
 * `verify-fix-loop.ts` (plan: docs/superpowers/plans/2026-12-20-verify-fix-loop-split.md).
 */

import type { VerifyRecipe } from "../types/index.js";
import { classifyCoverage, isVerifiedZeroCoverage } from "./coverage-signal.js";
import { hasProjectRegistrationViolations, type ProjectRegistrationCheckResult } from "./project-registration-check.js";
import { classifyTestCommands } from "./test-command-signal.js";
import type { FloorDelta } from "./verify-baseline.js";
import { deriveFailureIdentity, type FailureIdentity } from "./verify-fix-identity.js";
import type { FloorCheck } from "./verify-floor.js";
import type { VerifyVerdict } from "./verify-result.js";

export type VerifyFixSkipReason = "pre_existing_build_only" | "not_actionable";

export interface VerifyFixTriggerResult {
  shouldRun: boolean;
  identity?: FailureIdentity;
  skippedReason?: VerifyFixSkipReason;
}

/**
 * Decide whether this sprint's failure is one a code fixer can plausibly
 * repair. See `verify-fix-loop.ts`'s module doc for the full trigger/skip rule; the one hard
 * SKIP is a build failure the floor could only honestly call `pre-existing`
 * (`describeBuildMustFix`'s own rule in `verify-baseline.ts`) — repairing the
 * user's own already-broken build is out of scope for this run.
 */
export function computeVerifyFixTrigger(input: {
  verifyVerdict: VerifyVerdict;
  floorDelta?: FloorDelta;
  floorChecks?: FloorCheck[];
  recipe: VerifyRecipe | null;
  verifyOutput: string;
  /** S6 — see `VerifyPassOutcome.structureCheck`. Triggers the loop even when the floor passed. */
  structureCheck?: ProjectRegistrationCheckResult;
}): VerifyFixTriggerResult {
  const { verifyVerdict, floorDelta, recipe, verifyOutput, structureCheck } = input;

  // S6 — checked first and unconditionally: a violation here is actionable and
  // deterministic on its own, so it must trigger the loop even when the floor
  // PASSED and the recipe reports coverage (the very scenario this closes —
  // run mu54vrme4c87, both sprints scored `zero_coverage` and neither sprint
  // ever attempted a fix).
  if (hasProjectRegistrationViolations(structureCheck)) {
    return { shouldRun: true, identity: deriveFailureIdentity(input) };
  }

  // ── NEW INPUT PAIRS, deliberately NOT special-cased ──────────────────────
  //
  // The deterministic floor now runs on a model-reported FAIL/ERROR too
  // (sprint-runner.ts), so two pairs reach this function that previously could
  // not: a `VERIFY_FAIL` narration alongside a floor that ALSO failed with
  // `pre_existing_build_only` or `gate-could-not-run`. Before, a FAIL carried no
  // `floorDelta` at all and always fell through to the verify-verdict trigger
  // below, so the loop ran; now the two skip returns can pre-empt that.
  //
  // That pre-emption is the RIGHT outcome, and it is the reason the guard that
  // used to sit here was removed. Both skips rest on the same measured fact: on a
  // red build "no test result is attributable while it is red"
  // (`describeFloorFailure`), and an un-runnable gate "produces no evidence"
  // (`formatFloorDetail`) — so NOTHING a fixer round writes can be verified this
  // sprint either way, whatever the sub-agent's narration said. Declining the skip
  // would also mis-aim the round: `deriveFailureIdentity` keys it on the FLOOR's
  // `gate_could_not_run` / excused-build reading, pointing a code fixer at an
  // environment problem it cannot close — exactly the churn the `gate-could-not-run`
  // skip below was written against.
  //
  // Nothing is lost by skipping: the cause reaches `deriveNextAction` through the
  // floor evidence and comes out as a precise, human-actionable line. Measured on
  // this very run, `.muonroi-flow/runs/muc2joffe506/state.md`: "Next action:
  // Install the module the gate needs for the interpreter it uses, and declare it
  // in that project's manifest: `"backend/.venv/Scripts/python.exe" -m pytest`
  // never ran — No module named 'pydantic_core._pydantic_core'." A blind fixer
  // round is strictly worse than that: the one measured model-FAIL fix round on
  // this run (`sprints/1-verify-fix.json`) was `fixerSuccess: false` after
  // 600,009ms with an unchanged failure key.
  //
  // The sprint that motivated running the floor on FAIL is unaffected either way —
  // its floor PASSES, so neither skip fires and the loop runs exactly as before.
  if (floorDelta?.verdict === "fail" && floorDelta.failureKind === "build-failed") {
    if (floorDelta.buildAlreadyBroken === true && floorDelta.buildAttribution === "pre-existing") {
      return { shouldRun: false, skippedReason: "pre_existing_build_only" };
    }
    return { shouldRun: true, identity: deriveFailureIdentity(input) };
  }

  if (floorDelta?.verdict === "fail") {
    switch (floorDelta.failureKind) {
      case "test-regression":
      case "test-unattributable":
      case "test-absolute-no-baseline":
      case "no-tests-executed":
        return { shouldRun: true, identity: deriveFailureIdentity(input) };
      // Stated explicitly rather than left to `default`: a gate that could not
      // RUN is an environment fact, and the floor deliberately does not install
      // anything (verify-floor.ts "What is deliberately NOT run"), so a code
      // fixer cannot close it — spending a fix round here is the churn that
      // burned $1.405 for zero progress on run muc2joffe506. The cause still
      // reaches the next sprint as the `gate_could_not_run` carry-over reason,
      // where the implementation turn CAN declare the missing dependency in the
      // project's manifest.
      // Reached on a model-reported FAIL too, now that the floor runs for one —
      // see the NEW INPUT PAIRS note above for why the skip still stands there.
      case "gate-could-not-run":
        return { shouldRun: false, skippedReason: "not_actionable" };
      default:
        // "infra" (spawn error / timeout) — no evidence a code fixer can act on.
        break;
    }
  }

  // Same terms as `deriveFailureIdentity`'s zero-coverage branch, and they MUST
  // stay the same: this decides whether to spend a round, that names what the
  // round is for, and a trigger that fires on a failure the identity would not
  // call `zero_coverage` sends the fixer after nothing. See the full argument at
  // that branch — in short, only a zero the FLOOR measured is a finding, and an
  // unmeasured suite is not an uncovered one.
  const hasTests = classifyTestCommands(recipe).state === "present";
  const coverageIsZero = isVerifiedZeroCoverage(classifyCoverage(recipe));
  if (hasTests && coverageIsZero) {
    return { shouldRun: true, identity: deriveFailureIdentity(input) };
  }

  if ((verifyVerdict === "FAIL" || verifyVerdict === "UNKNOWN") && verifyOutput.trim().length > 0) {
    return { shouldRun: true, identity: deriveFailureIdentity(input) };
  }

  return {
    shouldRun: false,
    skippedReason: verifyVerdict === "FAIL" || verifyVerdict === "UNKNOWN" ? "not_actionable" : undefined,
  };
}
