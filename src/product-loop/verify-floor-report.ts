/**
 * src/product-loop/verify-floor-report.ts
 *
 * Render the verify floor's human/agent-readable detail: one headline per failure
 * kind, the baseline rule, one line per command, the newly-failing / pre-existing
 * lists (capped), the raw evidence when nothing structured stands in for it, and
 * the notes on a PASS. Split out of `verify-floor.ts` (plan:
 * docs/superpowers/plans/2026-12-20-verify-floor-split.md).
 */

import { describeBaselineRule, type FloorDelta } from "./verify-baseline.js";
import type { VerifyFloorResult } from "./verify-floor-types.js";

/** Cap on how many test names the message spells out before switching to a count. */
const MAX_NAMED_NEW = 25;
const MAX_NAMED_PRE_EXISTING = 5;

function bulletList(ids: string[], cap: number): string {
  const shown = ids.slice(0, cap).map((id) => `  - ${id}`);
  if (ids.length > cap) shown.push(`  - …and ${ids.length - cap} more`);
  return shown.join("\n");
}

/**
 * The headline sentence. Every failure kind gets its own, because the human (or
 * agent) response differs: broke-the-build, broke-a-test, and inherited-a-red-
 * suite are three different situations that the old single sentence — "the
 * project's own gates did not pass" — collapsed into one.
 */
function headline(delta: FloorDelta): string {
  switch (delta.failureKind) {
    case "build-failed":
      if (!delta.buildAlreadyBroken) {
        return "this run BROKE THE BUILD. The build/typecheck gate failed, and no test result is attributable while it is red.";
      }
      // buildAlreadyBroken === true: the baseline was ALSO red. Which of the
      // three honest outcomes applies decides the sentence — see BuildAttribution.
      if (delta.buildAttribution === "run-introduced") {
        return "the build/typecheck gate failed, and while the baseline was ALSO red, this run's failure does not match the baseline's — this run introduced its own break. The floor cannot open until THIS run's break is fixed.";
      }
      if (delta.buildAttribution === "unattributable") {
        return "the build/typecheck gate failed, and the baseline was ALSO red, but there is not enough evidence to tell whether this run caused it or only inherited it. Treat it as this run's responsibility — the floor cannot open until it is fixed.";
      }
      // "pre-existing" (or attribution not computed by an older caller) — the
      // original, byte-identical sentence.
      return "the build/typecheck gate failed, and it was ALREADY failing at baseline. This is not this run's doing — but nothing can be verified on a broken build, so the floor cannot open until it is fixed.";
    case "test-regression":
      return `this run BROKE ${delta.newlyFailing.length} TEST(S) that were passing at baseline.`;
    case "test-unattributable":
      return "a test command failed, but its output named no failing test. The failures could not be attributed, so no baseline can excuse them.";
    case "test-absolute-no-baseline":
      return "the test gate failed and there is no baseline to compare it against.";
    case "no-tests-executed":
      return "a test command executed ZERO tests. Absence of evidence is not evidence of correctness.";
    case "gate-could-not-run":
      // Names the ENVIRONMENT as the cause, and says what to do about it. The
      // per-command line below quotes the exact evidence, so the fix loop is
      // pointed at the missing dependency instead of at the project's tests.
      return "a gate command could not RUN — its launcher, module or script is missing, so it never reached the code. This is an environment problem, NOT a test or build failure: install the missing dependency (or declare it in the project's manifest) and re-run. The floor stays closed because an un-runnable gate produces no evidence.";
    case "infra":
      return "a gate command could not be run to completion (spawn error or timeout), so it produced no evidence.";
    default:
      return "the project's own gates did not pass.";
  }
}

/**
 * Whether the raw output tail still carries information the structured summary
 * does not. For a named test regression it does not — the test names ARE the
 * evidence, and a 4000-char tail of an already-truncated log is noise. For a
 * broken build or an unattributable failure the tail is the only evidence there
 * is.
 */
function needsRawEvidence(delta: FloorDelta): boolean {
  return delta.failureKind !== "test-regression";
}

export function formatFloorDetail(result: Omit<VerifyFloorResult, "detail">, testsSkipped: boolean): string {
  if (result.verdict === "unavailable") {
    return result.unavailableReason === "disabled"
      ? // "verdict", not "PASS": the floor is now run for every verdict the verify
        // sub-agent produces (sprint-runner.ts), so this note stands beside a FAIL
        // and an ERROR too, where "this PASS rests on…" would be a false statement.
        "Deterministic verify floor DISABLED (MUONROI_SPRINT_VERIFY_FLOOR=0) — this verdict rests on the verify sub-agent's narration alone, with no exit code behind it."
      : "Deterministic verify floor could not run: no build or test command was discoverable in the working tree. This verdict rests on the verify sub-agent's narration alone, with no exit code behind it.";
  }

  const lines = result.checks.map((c) => {
    const tolerated = c.ok ? "" : result.delta?.verdict === "pass" ? " — all failures pre-existing, tolerated" : "";
    const status = c.ok
      ? "OK"
      : c.spawnError
        ? `SPAWN-ERROR (${c.spawnError})`
        : c.timedOut
          ? "TIMEOUT"
          : c.couldNotRun
            ? `COULD-NOT-RUN (${c.couldNotRun.kind}: ${c.couldNotRun.evidence})`
            : c.noTests
              ? `NO-TESTS-EXECUTED (${c.noTests.kind}: ${c.noTests.evidence})`
              : `EXIT ${String(c.exitCode)}`;
    return `- [${c.kind}] \`${c.command}\` → ${status}${tolerated} (${c.elapsedMs}ms)`;
  });

  const delta = result.delta;
  const ruleLine = delta ? describeBaselineRule(delta) : "";

  if (result.verdict === "fail") {
    const parts: string[] = [
      `Deterministic verify floor FAILED — ${delta ? headline(delta) : "the project's own gates did not pass."}`,
    ];
    if (ruleLine) parts.push(ruleLine);
    parts.push(...lines);

    if (delta && delta.newlyFailing.length > 0) {
      // Under the absolute rule there is no baseline, so "newly" would be a
      // claim the floor cannot make — every failure is simply unattributed.
      const label =
        delta.rule === "delta"
          ? `Newly failing (${delta.newlyFailing.length}) — passing at baseline, failing now. Fix these:`
          : `Failing (${delta.newlyFailing.length}) — with no baseline the floor cannot say which of these this run caused:`;
      parts.push(`\n${label}\n${bulletList(delta.newlyFailing, MAX_NAMED_NEW)}`);
    }
    if (delta && delta.preExisting.length > 0) {
      parts.push(
        `\nAlready failing at baseline (${delta.preExisting.length}) — IGNORED ON PURPOSE, not this run's doing:\n${bulletList(delta.preExisting, MAX_NAMED_PRE_EXISTING)}`,
      );
    }

    if (!delta || needsRawEvidence(delta)) {
      const firstFail = result.checks.find((c) => !c.ok);
      const evidence = firstFail?.outputTail?.trim();
      if (evidence) parts.push(`\nFirst failing command output (tail):\n\`\`\`\n${evidence}\n\`\`\``);
    }
    return parts.filter(Boolean).join("\n");
  }

  const notes: string[] = [];
  if (ruleLine) notes.push(ruleLine);
  if (delta && delta.preExisting.length > 0) {
    notes.push(
      `NOTE: ${delta.preExisting.length} test(s) failed but were ALREADY failing at baseline, so they were ignored on purpose:\n${bulletList(delta.preExisting, MAX_NAMED_PRE_EXISTING)}`,
    );
  }
  if (delta && delta.fixed.length > 0) {
    notes.push(`NOTE: ${delta.fixed.length} test(s) that were failing at baseline now pass.`);
  }
  if (testsSkipped) {
    notes.push(
      "NOTE: the test tier was skipped (MUONROI_SPRINT_FLOOR_TESTS=0) — zero tests were executed by the floor.",
    );
  }
  return [`Deterministic verify floor PASSED.`, ...lines, ...notes].join("\n");
}
