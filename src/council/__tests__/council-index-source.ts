/**
 * The production files that hold `runCouncil` (council/index.ts) after its phase-2
 * split, for tests that read council source text. `index.ts` keeps only the driver;
 * each step lives in its own module, so a source pin that used to read index.ts
 * alone must read every file listed here.
 *
 * The list grows in the commit that creates a module. Every listed file must
 * exist: a stale entry fails loudly instead of silently shrinking what is read.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

const RUN_COUNCIL_SOURCES = [
  "index.ts",
  "council-run-state.ts",
  "council-step-roster.ts",
  "council-step-brief.ts",
  "council-step-debate-plan.ts",
  "council-step-launch.ts",
  "council-step-debate.ts",
  "council-step-synthesis.ts",
  "council-post-debate-card.ts",
  "council-post-debate-ask.ts",
  "council-post-debate-routes.ts",
  "council-plan-handoff.ts",
  "council-step-post-debate.ts",
  "council-step-persist.ts",
  "council-step-finish.ts",
];

/** File names relative to src/council, `index.ts` first. */
export function runCouncilSourceFiles(): string[] {
  for (const f of RUN_COUNCIL_SOURCES) {
    if (!existsSync(join(__dirname, "..", f))) {
      throw new Error(`council-index-source: listed file src/council/${f} does not exist`);
    }
  }
  return [...RUN_COUNCIL_SOURCES];
}
