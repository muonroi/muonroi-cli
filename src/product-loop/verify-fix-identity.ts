/**
 * src/product-loop/verify-fix-identity.ts
 *
 * Name a failure in the verify-fix loop's own vocabulary (`FailureIdentity`)
 * and derive its no-progress key, from what Step 5's verify+floor pass already
 * computed — never from free text. Also the verify text an identity is read
 * from (`verifyOutputOf`). Split out of `verify-fix-loop.ts` (plan:
 * docs/superpowers/plans/2026-12-20-verify-fix-loop-split.md).
 */

import type { ToolResult, VerifyRecipe } from "../types/index.js";
import { classifyCoverage, isVerifiedZeroCoverage } from "./coverage-signal.js";
import type { ProjectRegistrationCheckResult } from "./project-registration-check.js";
import { classifyTestCommands } from "./test-command-signal.js";
import { extractErrorSet, type FloorDelta } from "./verify-baseline.js";
import type { FloorCheck } from "./verify-floor.js";
import type { VerifyVerdict } from "./verify-result.js";

/**
 * What a failure IS, in a vocabulary the fix loop owns — never done-gate's own
 * strings, since the fix loop runs BEFORE the done-gate and must not imply an
 * equivalence that does not hold. `errorSet` is always sorted, so the same
 * failure produces the same key regardless of output ordering.
 */
export interface FailureIdentity {
  failedCondition: "engineering_floor" | "verify_verdict";
  reason: string;
  errorSet: string[];
}

/** Pull the failed build check's own `errorSet`, when the floor recorded one. */
function buildFailureErrorSet(delta: FloorDelta, checks: FloorCheck[] | undefined): string[] {
  if (!checks) return [];
  const failed = checks.find((c) => c.kind === "build" && c.command === delta.failedCommand && !c.ok);
  return failed?.errorSet ? [...failed.errorSet].sort() : [];
}

/**
 * The `verify_verdict` fallback identity's `errorSet` — reuses S5's
 * `extractErrorSet` (normalized build/typecheck error-code lines: `NU####`,
 * `CS####`, `TS####`, `MSB####`) against the verify output, UNIONED with any
 * failing test names the floor already parsed (`floorChecks[].failingTests`),
 * when a floor ran at all in this branch (it can: a self-verify/goal-gate
 * downgrade after a floor PASS still lands here with `floorChecks` set).
 * Neither source is free text — both are structured identifiers — so this
 * keeps the no-progress key free-text-free. Can still come back empty (plain
 * assertion-failure prose matches neither), which `deriveFailureIdentity`'s
 * caller must treat as UNDECIDABLE, never as a stable "same failure" key.
 */
function verifyVerdictErrorSet(verifyOutput: string, floorChecks: FloorCheck[] | undefined): string[] {
  const fromOutput = extractErrorSet(verifyOutput);
  const fromTests = floorChecks?.flatMap((c) => c.failingTests ?? []) ?? [];
  return [...new Set([...fromOutput, ...fromTests])].sort();
}

/**
 * S6 — the sorted, deduplicated manifest paths behind every GENUINE violation
 * (`solutionFile` set — never an ambiguous/parse-failure entry, which carries
 * no actionable path). This IS the identity's `errorSet` for a registration
 * violation: registering 1 of 2 unregistered projects removes one path from
 * this set, so `computeFailureKey` sees a different key and correctly reads
 * that as PROGRESS rather than "the same failure recurred" — the acceptance
 * review's blocker #2 (an empty `errorSet` made partial registration
 * indistinguishable from no progress at all).
 */
function structureManifestErrorSet(structureCheck: ProjectRegistrationCheckResult | undefined): string[] {
  if (!structureCheck) return [];
  const paths = structureCheck.ecosystems
    .filter((e) => e.status === "violations")
    .flatMap((e) => e.unregistered.filter((u) => u.solutionFile).map((u) => u.manifest));
  return [...new Set(paths)].sort();
}

/**
 * S6 — fold a registration violation into an ALREADY-COMPUTED identity rather
 * than replacing it, so a build failure and a registration violation that
 * coexist both stay visible in the key: `reason` gets a deterministic
 * `+project_not_registered` suffix and `errorSet` becomes the union of the
 * base identity's own errors and the unregistered manifest paths. Either side
 * changing (a build error fixed, or one more project registered) changes the
 * combined key, so neither side's progress can mask the other's — the
 * acceptance review's blocker #2, the coexistence case.
 */
function withStructureViolation(base: FailureIdentity, structureManifests: readonly string[]): FailureIdentity {
  if (structureManifests.length === 0) return base;
  return {
    failedCondition: base.failedCondition,
    reason: `${base.reason}+project_not_registered`,
    errorSet: [...new Set([...base.errorSet, ...structureManifests])].sort(),
  };
}

/**
 * Derive the failure's identity from what Step 5's routine already computed —
 * never from free-form text. Build failures with no baseline confirmation of
 * "already broken" (`buildAlreadyBroken === false`) are treated as this run's
 * own regression: a baseline that recorded a good build is authoritative
 * evidence the run broke it, same as an explicit `run-introduced` attribution.
 */
export function deriveFailureIdentity(input: {
  verifyVerdict: VerifyVerdict;
  floorDelta?: FloorDelta;
  floorChecks?: FloorCheck[];
  recipe: VerifyRecipe | null;
  /** Required for the `verify_verdict` fallback's errorSet extraction. */
  verifyOutput: string;
  /** S6 — see `VerifyPassOutcome.structureCheck`. */
  structureCheck?: ProjectRegistrationCheckResult;
}): FailureIdentity {
  const { verifyVerdict, floorDelta, floorChecks, recipe, verifyOutput, structureCheck } = input;
  const structureManifests = structureManifestErrorSet(structureCheck);
  const structureViolated = structureManifests.length > 0;

  // A build failure the floor could only call pre-existing is not this run's
  // doing (see computeVerifyFixTrigger's own skip rule for the pure case) —
  // it must never be blended into the identity, or fixing an UNRELATED
  // registration violation would look like it also touched a build break
  // nobody asked this run to fix. `computeVerifyFixTrigger` only reaches this
  // function for a pre-existing-only build when `structureViolated` is ALSO
  // true (its own skip already covers the pure pre-existing case), so falling
  // through to the plain structure/verify_verdict branches below is correct
  // here, not merely defensive.
  const buildExcused =
    floorDelta?.verdict === "fail" &&
    floorDelta.failureKind === "build-failed" &&
    floorDelta.buildAlreadyBroken === true &&
    floorDelta.buildAttribution === "pre-existing";

  if (floorDelta?.verdict === "fail" && !buildExcused) {
    switch (floorDelta.failureKind) {
      case "build-failed": {
        const reason =
          floorDelta.buildAlreadyBroken === true && floorDelta.buildAttribution === "unattributable"
            ? "build_unattributable"
            : "build_run_introduced";
        return withStructureViolation(
          { failedCondition: "engineering_floor", reason, errorSet: buildFailureErrorSet(floorDelta, floorChecks) },
          structureManifests,
        );
      }
      case "no-tests-executed":
        return withStructureViolation(
          { failedCondition: "engineering_floor", reason: "no_tests_executed", errorSet: [] },
          structureManifests,
        );
      case "test-regression":
        return withStructureViolation(
          {
            failedCondition: "engineering_floor",
            reason: "test_regression",
            errorSet: [...floorDelta.newlyFailing].sort(),
          },
          structureManifests,
        );
      case "test-unattributable":
        return withStructureViolation(
          { failedCondition: "engineering_floor", reason: "test_unattributable", errorSet: [] },
          structureManifests,
        );
      case "test-absolute-no-baseline":
        return withStructureViolation(
          {
            failedCondition: "engineering_floor",
            reason: "test_absolute_no_baseline",
            errorSet: [...floorDelta.newlyFailing].sort(),
          },
          structureManifests,
        );
      // An un-runnable gate is an ENVIRONMENT fact, so it gets its own reason
      // rather than falling to `unknown`. Routing it to a test/build reason
      // would send the fix loop after code that is fine — the same
      // misattribution the `gate-could-not-run` kind exists to end.
      case "gate-could-not-run":
        return withStructureViolation(
          { failedCondition: "engineering_floor", reason: "gate_could_not_run", errorSet: [] },
          structureManifests,
        );
      case "infra":
        return withStructureViolation(
          { failedCondition: "engineering_floor", reason: "infra", errorSet: [] },
          structureManifests,
        );
      default:
        return withStructureViolation(
          { failedCondition: "engineering_floor", reason: "unknown", errorSet: [] },
          structureManifests,
        );
    }
  }

  // S6 — a new project not registered in its solution is a deterministic,
  // unambiguous fact independent of the floor's own verdict (the floor can
  // PASS while the new project's tests never ran at all — that is exactly
  // what "not registered" means). Checked before the zero_coverage/verify_
  // verdict fallbacks below because it is usually their ROOT CAUSE in the
  // exact scenario the fix loop closes (an unregistered project's tests never
  // run at all, which IS zero coverage) — the more specific, actionable
  // signal wins rather than being silently absorbed into a generic one.
  if (structureViolated) {
    return { failedCondition: "engineering_floor", reason: "project_not_registered", errorSet: structureManifests };
  }

  // THE THIRD READER of `coverage`, and it used to carry the coercion the other
  // two had already removed: `(recipe?.coverage ?? 0) > 0` reads "nobody measured
  // coverage" as "coverage is zero", which is the exact defect
  // `coverage-signal.ts` was written to delete. It now uses the same predicate
  // the done-gate uses, so only a zero the FLOOR actually measured names this
  // failure.
  //
  // WHICH PREDICATE AND WHY (the module asks a third caller to say): the
  // consequence here matches the done-gate's, not CB-3's — a fix round spent on
  // an invented failure is silent and self-repeating, nothing prompts the user,
  // and the fixer is sent after coverage that may already exist. So
  // `isVerifiedZeroCoverage`, never `isClaimedZeroCoverage`.
  //
  // This became urgent rather than merely wrong in the same change that unioned
  // the disk-derived test commands into the recipe: before it, a project whose
  // recipe carried `testCommands: []` (qa-platform's stored
  // `.muonroi-cli/environment.json`) made `hasTests` false and this branch
  // unreachable. Afterwards `hasTests` is true and `coverage` is null, so a
  // sprint whose own gates went GREEN would have burned a round on `zero_coverage`.
  const hasTests = classifyTestCommands(recipe).state === "present";
  const coverageIsZero = isVerifiedZeroCoverage(classifyCoverage(recipe));
  if (hasTests && coverageIsZero) {
    return { failedCondition: "engineering_floor", reason: "zero_coverage", errorSet: [] };
  }

  return {
    failedCondition: "verify_verdict",
    reason: verifyVerdict,
    errorSet: verifyVerdictErrorSet(verifyOutput, floorChecks),
  };
}

/**
 * True when an identity's key cannot be trusted to prove "the exact same
 * failure recurred" — only the `verify_verdict` fallback with an EMPTY
 * errorSet (no recognizable error code, no parsed failing test name). Two
 * rounds landing here produce the SAME key (`verify_verdict:<V>:`) even when
 * the underlying problem changed, so a key match in this state must not be
 * read as no-progress — see `runVerifyFixLoop`'s `noProgressUndecidable`.
 */
export function isFailureKeyUndecidable(identity: FailureIdentity): boolean {
  return identity.failedCondition === "verify_verdict" && identity.errorSet.length === 0;
}

/**
 * The no-progress key — built ONLY from `failedCondition` + `reason` + the
 * sorted `errorSet`, NEVER free text (a model rephrasing its own narration
 * between rounds must not defeat the no-progress stop). Mirrors the same
 * discipline `plan-adherence-review.ts`'s `deviationKey` already applies to
 * task ids + the reviewer's own `deviation` field.
 */
export function computeFailureKey(identity: FailureIdentity): string {
  return `${identity.failedCondition}:${identity.reason}:${identity.errorSet.join(",")}`;
}

export function verifyOutputOf(tr: ToolResult): string {
  return (tr.error?.trim() ? tr.error : (tr.output ?? "")).trim();
}
