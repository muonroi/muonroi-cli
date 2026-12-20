/**
 * src/product-loop/verify-floor-commands.ts
 *
 * Discover the verify floor's gate commands and the project's ecosystem from the
 * working tree (`inferVerifyProjectProfile`), never from the model's recipe, and
 * classify style gates (`lint` / `check`), which do not block by default. Split
 * out of `verify-floor.ts` (plan: docs/superpowers/plans/2026-12-20-verify-floor-split.md).
 */

import type { VerifyRecipe } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { inferVerifyProjectProfile } from "../verify/recipes.js";
import { areStyleGatesBlocking } from "./verify-floor-config.js";

/**
 * A discovered gate is a STYLE gate when it is the project's `lint` or `check`
 * script. `inferFallbackRecipe` folds `["test", "check", "lint"]` into one
 * `testCommands` array (`src/verify/recipes.ts:263-267`), so the floor
 * re-separates them here.
 *
 * Why they do not block by default: a style violation is not a broken build,
 * lint configurations drift independently of correctness, and a repository whose
 * lint gate is already red at its base commit would fail EVERY sprint for a
 * reason no sprint caused. Measured on this repo at 29b5abfe, `bun run lint`
 * reports 492 errors / 1276 warnings with a clean working tree — a floor that
 * blocked on it could never pass, which is indistinguishable from no floor.
 *
 * Set `MUONROI_SPRINT_FLOOR_STYLE_GATES=1` to make style gates blocking too.
 */
const STYLE_SCRIPT_SUFFIX = /(?:^|\s)(?:lint|check)$/;

export function isStyleGate(command: string): boolean {
  return STYLE_SCRIPT_SUFFIX.test(command.trim());
}

/**
 * Discover the floor's commands from the working tree.
 *
 * `buildCommands` is the recipe's build + typecheck tier; `testCommands` is its
 * test/check/lint tier (see `inferFallbackRecipe` in `src/verify/recipes.ts`).
 * Both are whatever the project declares — this function names no tool.
 */
export function resolveFloorCommands(cwd: string): { build: string[]; test: string[] } {
  try {
    const profile = inferVerifyProjectProfile(cwd);
    const recipe: VerifyRecipe = profile.recipe;
    const blockStyle = areStyleGatesBlocking();
    return {
      build: [...(recipe.buildCommands ?? [])].filter((c) => c.trim().length > 0),
      test: [...(recipe.testCommands ?? [])]
        .filter((c) => c.trim().length > 0)
        .filter((c) => blockStyle || !isStyleGate(c)),
    };
  } catch (err) {
    logger.error(
      "orchestrator",
      `[verify-floor] command discovery failed for cwd=${cwd}: ${err instanceof Error ? err.message : String(err)}`,
      {
        operation: "resolveFloorCommands",
        cwd,
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      },
    );
    return { build: [], test: [] };
  }
}

/**
 * The project's ecosystem, from the same disk probe `resolveFloorCommands` uses
 * — never from the model's recipe, for the same anti-gaming reason.
 *
 * Only ever used to pick a coverage grammar. Returns null when the probe fails,
 * and the floor then measures no coverage rather than guessing a grammar; that
 * is an honest "unmeasured", which blocks nothing.
 */
export function resolveFloorEcosystem(cwd: string): string | null {
  try {
    const ecosystem = inferVerifyProjectProfile(cwd).recipe.ecosystem;
    return typeof ecosystem === "string" && ecosystem.trim() ? ecosystem.trim() : null;
  } catch (err) {
    logger.warn(
      "orchestrator",
      `[verify-floor] ecosystem discovery failed for cwd=${cwd} — coverage will not be measured this run`,
      {
        operation: "resolveFloorEcosystem",
        cwd,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      },
    );
    return null;
  }
}
