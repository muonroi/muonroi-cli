import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The production source of `runLoopDriver`, for the tests that pin its call-site text.
 *
 * runLoopDriver's stages live in loop-driver.ts plus the step modules split out of it
 * (docs/superpowers/plans/2026-12-20-loop-driver-split.md), so the pins read their
 * concatenation and a stage can move without its pin moving. An explicit list, not a
 * glob: every listed file must exist (a missing one throws).
 */
const LOOP_DRIVER_SOURCE_FILES = [
  "loop-driver.ts",
  "loop-step-discover.ts",
  "loop-step-gather.ts",
  "loop-step-research.ts",
  "loop-step-scoping.ts",
] as const;

export function readLoopDriverSource(): string {
  return LOOP_DRIVER_SOURCE_FILES.map((file) =>
    readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8"),
  ).join("\n");
}
