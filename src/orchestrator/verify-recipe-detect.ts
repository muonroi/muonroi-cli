/**
 * Verify-recipe detection for an Agent (moved from orchestrator.ts, Agent split phase 2).
 *
 * The Agent reaches it through `Agent.detectVerifyRecipe`, which builds the host from
 * late-bound closures so a `vi.spyOn(agent, "runTaskRequest")` still intercepts the turn.
 */

import type { TaskRequest, ToolResult, VerifyRecipe } from "../types/index.js";
import type { SandboxSettings } from "../utils/settings.js";
import {
  buildVerifyDetectPrompt,
  inferVerifyProjectProfile,
  normalizeVerifyRecipe,
  shouldTrustDeterministicRecipe,
} from "../verify/entrypoint.js";
import { extractJsonObject } from "./batch-utils.js";

export interface VerifyRecipeDetectHost {
  getCwd(): string;
  getSandboxSettings(): SandboxSettings;
  runTaskRequest(
    request: TaskRequest,
    onActivity?: (detail: string) => void,
    abortSignal?: AbortSignal,
  ): Promise<ToolResult>;
}

export async function detectVerifyRecipeWith(
  host: VerifyRecipeDetectHost,
  settings?: SandboxSettings,
  abortSignal?: AbortSignal,
): Promise<VerifyRecipe | null> {
  const cwd = host.getCwd();
  const effectiveSettings = settings ?? host.getSandboxSettings();

  // Primary: LLM verify-detect turn — a codebase-aware, richer recipe.
  let llmRecipe: VerifyRecipe | null = null;
  try {
    const result = await host.runTaskRequest(
      {
        agent: "verify-detect",
        description: "Detect verification recipe",
        prompt: buildVerifyDetectPrompt(cwd, effectiveSettings),
      },
      undefined,
      abortSignal,
    );
    if (result.success && result.output) {
      const maybeJson = extractJsonObject(result.output);
      if (maybeJson) llmRecipe = normalizeVerifyRecipe(JSON.parse(maybeJson));
    }
  } catch (err) {
    console.error(`[orchestrator] verify-detect turn failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (llmRecipe) return llmRecipe;

  // Deterministic fallback: an existing repo with a recognizable manifest
  // (package.json test script, *.sln, pyproject, …) yields a reliable recipe
  // WITHOUT an LLM. This stops CB-3 from false-halting an in-place /ideal
  // migration with the "Recovery options" card purely because the flaky
  // verify-detect model returned no parseable JSON (root cause of the
  // existing-repo implementation-reachability halt). Only trusted when the
  // profiler recognizes the ecosystem AND found real test commands.
  try {
    const profile = inferVerifyProjectProfile(cwd, effectiveSettings);
    if (shouldTrustDeterministicRecipe(profile.recipe)) {
      return profile.recipe;
    }
  } catch (err) {
    console.error(
      `[orchestrator] deterministic verify-recipe fallback failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return null;
}
