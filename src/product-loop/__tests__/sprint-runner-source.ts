import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The production source of `runSprint`, for the tests that pin its call-site text.
 *
 * runSprint's steps live in sprint-runner.ts plus the step modules split out of it
 * (docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md), so the pins read
 * their concatenation and a step can move without its pin moving. An explicit list,
 * not a glob: every listed file must exist (a missing one throws), and
 * sprint-impl-stage.ts is deliberately absent — it DEFINES withIsolatedImplDeadline,
 * which a negative pin forbids at a runSprint call site.
 */
const SPRINT_RUNNER_SOURCE_FILES = [
  "sprint-runner.ts",
  "sprint-verify-pass.ts",
  "sprint-step-preflight.ts",
  "sprint-step-plan.ts",
  "sprint-step-implement.ts",
  "sprint-step-adherence.ts",
  "sprint-step-verify.ts",
  "sprint-step-gates.ts",
  "sprint-step-judge.ts",
  "sprint-step-record.ts",
  "sprint-step-item-debate.ts",
  "sprint-state.ts",
  "test-runner-evidence.ts",
] as const;

export function readSprintRunnerSource(): string {
  return SPRINT_RUNNER_SOURCE_FILES.map((file) =>
    readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8"),
  ).join("\n");
}
