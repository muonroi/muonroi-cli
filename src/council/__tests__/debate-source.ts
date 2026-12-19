import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The production source of `runDebate`, for the tests that pin its call-site text.
 *
 * runDebate's steps live in debate.ts plus the step modules split out of it
 * (docs/superpowers/plans/2026-12-20-council-debate-split.md), so the pins read
 * their concatenation and a step can move without its pin moving. An explicit
 * list, not a glob: every listed file must exist (a missing one throws), and the
 * list grows in the commit that creates a file.
 */
export const DEBATE_SOURCE_FILES = [
  "debate.ts",
  "debate-run-state.ts",
  "debate-grounding-pass.ts",
  "debate-step-research.ts",
  "debate-step-openings.ts",
  "debate-step-round-plan.ts",
  "debate-round-exchange.ts",
  "debate-round-results.ts",
  "debate-round-evaluate.ts",
  "debate-round-apply.ts",
  "debate-round-decide.ts",
  "debate-round.ts",
  "debate-step-finalize.ts",
] as const;

export function readDebateSource(): string {
  return DEBATE_SOURCE_FILES.map((file) =>
    readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8"),
  ).join("\n");
}
