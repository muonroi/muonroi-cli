/**
 * src/product-loop/verify-floor-verdict.ts
 *
 * Fold the deterministic verify floor's result into the sprint's verify verdict:
 * authoritative in both directions, but only over the verdicts it may speak for
 * and only when it actually ran. Split out of `verify-floor.ts` (plan:
 * docs/superpowers/plans/2026-12-20-verify-floor-split.md).
 */

import type { VerifyFloorResult } from "./verify-floor-types.js";
import type { VerifyVerdict } from "./verify-result.js";

/**
 * Fold the floor's result into the sprint verdict.
 *
 * The floor is authoritative in BOTH directions — but only over the verdicts it
 * is entitled to speak for, and only when it actually ran.
 *
 * ## Why it now upgrades, and why that was the whole bug
 *
 * The floor used to run only when the model had already claimed PASS, so it
 * could veto but never admit. Measured, run `mttwpmu8ee5b`: the baseline was
 * captured successfully (`buildOk=true`, 31 pre-existing failures, 53s of real
 * work) and then never read, because the model's verdict came back UNKNOWN
 * rather than PASS. Both sprints ended `failedCondition: "engineering_floor"`,
 * `score: 0`, and the run shipped nothing — gated by a model narration while a
 * green delta from the project's own build and test commands sat unused.
 *
 * ## UNKNOWN and FAIL are NOT the same input, and are not treated the same
 *
 * - `UNKNOWN` is the ABSENCE of a claim: the sub-agent emitted neither verdict
 *   marker (it ran out of steps, wandered, or its narration was polluted). There
 *   is nothing to contradict, so the floor may supply the verdict the model
 *   failed to. Exit codes are strictly better evidence than silence.
 * - `FAIL` is a POSITIVE claim: the sub-agent looked at its own run and reported
 *   failure. Overriding that is a categorically stronger and more dangerous
 *   assertion — the model may have observed something the floor's command set
 *   cannot (a smoke step, a browser phase, a runtime crash outside the test
 *   runner). A green build does not disprove it. So FAIL is never upgraded.
 * - `ERROR` means the verify machinery itself broke (`tr.error` set). The floor
 *   speaks to the code under test, not to the harness that could not run, so it
 *   is never upgraded either.
 *
 * ## What is unchanged
 *
 * - A floor FAIL still overrides a claimed PASS (the original downgrade).
 * - A floor that could NOT run (`unavailable`) changes nothing in either
 *   direction: it must not manufacture a FAIL (that would brick every project
 *   the recipe profiler does not recognise, and every greenfield sprint 1), and
 *   it obviously cannot manufacture a PASS. It only returns a note saying, in
 *   the sprint's own transcript, that nothing deterministic stands behind the
 *   verdict.
 */
export function applyVerifyFloor(
  current: VerifyVerdict,
  floor: VerifyFloorResult,
): { verdict: VerifyVerdict; downgraded: boolean; upgraded: boolean; note: string } {
  // No evidence either way — today's behaviour, deliberately preserved.
  if (floor.verdict === "unavailable") {
    return { verdict: current, downgraded: false, upgraded: false, note: floor.detail };
  }

  if (floor.verdict === "fail") {
    // Only a claimed PASS is contradicted. FAIL is already FAIL; ERROR and
    // UNKNOWN both already fail the engineering floor, and rewriting them here
    // would change failure-signature routing for no gain in the verdict.
    if (current === "PASS") {
      return { verdict: "FAIL", downgraded: true, upgraded: false, note: floor.detail };
    }
    return { verdict: current, downgraded: false, upgraded: false, note: floor.detail };
  }

  // floor.verdict === "pass" — the project's own build/typecheck and test
  // commands ran to completion and produced no regression against the baseline.
  if (current === "UNKNOWN") {
    return { verdict: "PASS", downgraded: false, upgraded: true, note: floor.detail };
  }
  return { verdict: current, downgraded: false, upgraded: false, note: floor.detail };
}
