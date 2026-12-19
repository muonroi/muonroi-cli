/**
 * src/product-loop/sprint-step-preflight.ts
 *
 * runSprint Step 2: detect the verify recipe BEFORE the planner spends a token, and
 * halt with the CB-3 recovery card when there is none (greenfield sprint 1 excepted).
 * Moved verbatim out of runSprint (phase 2, docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md).
 * Never imports ./sprint-runner.js.
 */

import { logUIInteraction } from "../storage/index.js";
import type { StreamChunk, VerifyRecipe } from "../types/index.js";
import { getIsolatedTaskDeadlineMs, withDeadlineRace } from "../utils/llm-deadline.js";
import { logger } from "../utils/logger.js";
import type { VerifyAgentLike } from "../verify/orchestrator.js";
import { CB3_verifyBlank } from "./circuit-breakers.js";
import { readProjectContext } from "./discovery-persistence.js";
import { deriveNextAction } from "./next-action.js";
import { emitAgentRuntimeEvent, type SprintEnv } from "./sprint-state.js";
import { buildVerifyAgent } from "./sprint-verify-stage.js";
import { measureTestRunnerEvidence } from "./test-runner-evidence.js";
import type { HaltChunk } from "./types.js";

/** Step 2's outcome: a CB-3 halt (its card already yielded) or what Step 5 verifies with. */
export type VerifyPreflight =
  | { halted: true }
  | { halted: false; verifyAgent: VerifyAgentLike; verifyRecipe: VerifyRecipe | null };

export async function* runVerifyRecipePreflight(env: SprintEnv): AsyncGenerator<StreamChunk, VerifyPreflight, unknown> {
  const { sprintN, ctx, cwd } = env;
  // ── Step 2: Detect verify recipe BEFORE the planner spends any token ──────
  // CB-3 fires deterministically on sprint 1 if recipe is null or coverage === 0.
  const verifyAgent = buildVerifyAgent(ctx, cwd);
  // Wall-clock backstop: `detectVerifyRecipe` runs a `verify-detect` LLM
  // sub-agent turn (orchestrator.detectVerifyRecipe → runTaskRequest). Like the
  // impl/verify stages, that turn can finish its stream then wedge on the JS side
  // afterward — and this call site had NO deadline, so a single hung verify-detect
  // turn bricked the entire /ideal run silently, right after "Committed: N sprints
  // planned" and BEFORE the "Sprint N — Planning" yield (observed live 2026-07-13:
  // 8+ min frozen frame, no forward progress). Race it against the shared isolated-
  // task deadline; a timeout falls through to `null` → CB-3 emits the actionable
  // recovery card instead of hanging. (The bridge signature does not thread an
  // abortSignal, so this caller-side race is the guarantee.)
  let verifyRecipe: VerifyRecipe | null;
  try {
    verifyRecipe = await withDeadlineRace(
      () => verifyAgent.detectVerifyRecipe(verifyAgent.getSandboxSettings()),
      getIsolatedTaskDeadlineMs(),
      `sprint-${sprintN}-detect-verify`,
    );
  } catch (err) {
    console.error(
      `[sprint-runner] detectVerifyRecipe timed out/failed (sprint ${sprintN}, run ${ctx.runId}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    verifyRecipe = null;
  }
  const cb3 = CB3_verifyBlank(sprintN, verifyRecipe);
  // Greenfield build-first (Task #8): on a fresh greenfield /ideal run the first
  // sprint has nothing to verify yet — detectVerifyRecipe legitimately returns
  // null / zero-coverage because the code and tests do not exist until THIS sprint
  // builds them. Halting here (CB-3) would trap every greenfield idea before a
  // single line is written. So for sprint 1 of a greenfield run, bypass the halt
  // and let the implement stage scaffold the first increment; the verify stage
  // re-detects the recipe from the code it creates (Step 5 reads
  // verifyResult.verifyRecipe, not this one). The halt is preserved for EXISTING
  // projects, where a missing recipe is a real "I can't tell how to test this"
  // signal that warrants the recovery card. Opt out with
  // MUONROI_IDEAL_GREENFIELD_BUILD_FIRST=0.
  let greenfieldBuildFirst = false;
  if (cb3.halt && sprintN === 1 && process.env.MUONROI_IDEAL_GREENFIELD_BUILD_FIRST !== "0") {
    try {
      const pc = await readProjectContext(ctx.flowDir, ctx.runId);
      greenfieldBuildFirst = pc?.detection?.classification === "greenfield";
    } catch (err) {
      // No project context means "not known greenfield": keep the recovery card.
      logger.debug("orchestrator", "[sprint-runner] greenfield probe could not read project context", {
        runId: ctx.runId,
        error: err instanceof Error ? err.message : String(err),
      });
      greenfieldBuildFirst = false;
    }
  }
  if (greenfieldBuildFirst) {
    yield {
      type: "content",
      content:
        `\n> Greenfield: no verify recipe exists yet (nothing is built). Proceeding to build the ` +
        `first increment — it will be verified against the code and tests this sprint creates.\n`,
    } as StreamChunk;
  }
  if (cb3.halt && !greenfieldBuildFirst) {
    // Yield a structured halt chunk so the TUI can render an actionable recovery
    // card (Task 5.2). Do NOT throw — callers must discriminate on chunk.type.
    // The card renders `detail` above its options (halt-recovery-card.tsx). It
    // used to be absent, so the card named three options and no reason to prefer
    // any of them, while the resume digest — written from the SAME failure
    // vocabulary — said "Retry sprint N". Both now read `deriveNextAction`, so
    // the card and the digest cannot recommend opposite things again.
    const cb3Advice = deriveNextAction({
      sprintN,
      verdict: { pass: false, score: 0, failedCondition: "engineering_floor", reason: cb3.reason ?? "no_recipe" },
      testRunnerEvidence: await measureTestRunnerEvidence(cwd),
      // CB-3 halts on `isClaimedZeroCoverage` — a figure the verify sub-agent
      // wrote into its own recipe, which nothing measured (circuit-breakers.ts).
      coverageZeroProvenance: "claimed",
    });
    const haltChunk: HaltChunk = {
      type: "halt",
      reason: cb3.reason ?? "no_recipe",
      detail: cb3Advice.action,
      // The SAME advice object `detail` was phrased from, so the card's
      // recommendation is derived from the verdict rather than guessed:
      // `deriveHaltRecommendation` reads its locus to decide which offered
      // option performs the fix. A second deriveNextAction call here would be
      // the parallel rule this avoids.
      advice: cb3Advice,
      recovery_options: [
        {
          id: "init_new",
          label: "Init new project",
          description: "Bootstrap a new project from muonroi-building-block (BE) + a FE adapter.",
        },
        {
          id: "point_to_existing",
          label: "Point to existing project",
          description: "Provide a path; re-run verify-detect against that directory.",
        },
        {
          id: "continue_as_council",
          label: "Continue as council brainstorm",
          description: "Skip CB-3 and verify gates; produce a spec.md from a council debate.",
        },
      ],
    };
    // Emit sprint-halt BEFORE yielding the halt chunk so the driver receives the
    // event before the modal appears (agent-mode only; no-op otherwise).
    emitAgentRuntimeEvent({
      t: "event",
      kind: "sprint-halt",
      sprintN,
      reason: cb3.reason ?? "no_recipe",
      runId: ctx.runId,
    });
    logUIInteraction(ctx.sessionId, {
      subtype: "sprint_halt",
      data: { sprintN, reason: cb3.reason ?? "no_recipe", runId: ctx.runId },
    });
    // Wrap the structured halt payload into the canonical StreamChunk shape
    // the TUI consumer expects: `{ type: "halt", haltChunk }`. Yielding the
    // bare HaltChunk caused the TUI to silently swallow the chunk because
    // `chunk.haltChunk` was undefined at the consumer site (src/ui/app.tsx).
    yield { type: "halt", haltChunk } as StreamChunk;
    return { halted: true };
  }
  return { halted: false, verifyAgent, verifyRecipe };
}
