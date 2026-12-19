/**
 * src/product-loop/sprint-state.ts
 *
 * What runSprint's steps share. Never imports ./sprint-runner.js: test files
 * replace that module wholesale (`vi.mock("../sprint-runner.js", () => ({ runSprint }))`),
 * so a step module that reached back into it would get the mock.
 */

import type { SprintVerifyFixRecord } from "../flow/run-artifacts.js";
import { logUIInteraction } from "../storage/index.js";
import type { ToolResult, VerifyRecipe } from "../types/index.js";
import { logger } from "../utils/logger.js";
import type { ContinueFeedback } from "./feedback-routing.js";
import type { RunSpend } from "./run-spend.js";
import type { SprintPlanArtifact } from "./sprint-plan-artifact.js";
import type { DriverContext, IterationState, ProductSpec, RoleSlot } from "./types.js";
import type { FloorDelta } from "./verify-baseline.js";
import type { FloorCheck } from "./verify-floor.js";
import type { VerifyVerdict } from "./verify-result.js";

export interface RunSprintArgs {
  sprintN: number;
  ctx: DriverContext;
  productSpec: ProductSpec;
  roleAssignments: Map<RoleSlot, { modelId: string; provider: string; tier?: string }>;
  history: IterationState[];
  /**
   * Optional carry-over from previous sprint's failed done-gate condition.
   * Sprint-runner prepends it to the planner topic so the council plans for it.
   */
  carryOver?: ContinueFeedback;
  /**
   * Optional phase scope for subsystem E phase-orchestrator.
   * When present the done-gate evaluates only the subset of criteria whose ids
   * are listed in `criteria`; all other criteria are excluded from the gate
   * scoring. Prompts still receive the full criteria set for agent context.
   */
  phaseScope?: { criteria: string[]; scope: string };
}

/**
 * What every sprint step READS and none writes: runSprint's arguments plus what it
 * derives from them once, before Step 2.
 */
export interface SprintEnv extends RunSprintArgs {
  runDir: string;
  cwd: string;
  /** N4(a) — the spend gauge at sprint entry; Step 8 reports the delta. */
  sprintSpendStart: RunSpend;
  /** The host loop handed to a council when the driver wired none. */
  noopProcess: NonNullable<DriverContext["processMessageFn"]>;
}

/**
 * Everything more than one sprint step WRITES. One object per sprint, passed by
 * reference, so a value one step assigns is the value every later step reads —
 * the job runSprint's `let` locals did while every step shared one function body.
 */
export interface SprintState {
  // S3b — hoisted so it survives past the S3a build/persist try block below:
  // both the implementation-prompt checklist and the task-aware
  // plan-adherence review read it. Stays null when nothing could be built —
  // every consumer below treats null the same as "no tasks known".
  planArtifact: SprintPlanArtifact | null;
  // Plan deviations that survive the bounded fixer rounds — carried into the next
  // sprint's focus (Step 9) so "chưa tuân thủ" work continues rather than being
  // silently dropped after the review.
  residualPlanDeviations: string[];
  // S3b — unfinished sprint tasks (the reviewer's own verdict, never diff-touch
  // alone) survive into the next sprint's focus the same way, right below.
  unfinishedTasks: Array<{ id: string; title: string }>;
  // S5 — a build break the verify floor could NOT honestly excuse as
  // pre-existing (run-introduced or unattributable, see describeBuildMustFix in
  // verify-baseline.ts) carries into the next sprint's focus the same way.
  floorMustFixNote: string | undefined;
  // The floor's own evidence for the LAST pass this sprint reached, hoisted out
  // of `runVerifyAndFloorPass` / the S4 loop so the end-of-sprint message can
  // quote it. Without it a `gate-could-not-run` failure — which already knows
  // the exact missing module (`detectGateCouldNotRun`) — reached the user as the
  // done-gate's coarse `verify_FAIL` and the precise fact was discarded.
  floorDeltaFinal: FloorDelta | undefined;
  floorChecksFinal: FloorCheck[] | undefined;
  // The floor's formatted per-command record for the LAST pass this sprint
  // reached, persisted into `sprints/<n>-verify.md`. Hoisted for the same reason
  // as the two above, and needed for one more: the floor's measured build/test
  // results were previously absent from that artifact on EVERY path — it only
  // ever reached `verifyResult.error` on a downgrade — so a sprint whose gates
  // ran green left no record of it having happened at all.
  floorDetailFinal: string | undefined;
  // S6 — the final project-registration-check result for this sprint (the
  // last verify+floor pass the S4 loop reached), used to write
  // `sprints/<n>-structure.json` and a note in `sprints/<n>-verify.md`.
  structureCheckFinal: import("./project-registration-check.js").ProjectRegistrationCheckResult | undefined;
  /**
   * F5/K — the commit this run started from, for the goal gate's committed half.
   *
   * Assigned inside `runVerifyAndFloorPass` off the SAME baseline record the
   * project-registration check there already loads, rather than by a second git
   * call or a second file read: `verify-baseline.json`'s `gitCommit` is the only
   * SHA the run records anywhere (`SprintOutcome` in ../flow/run-artifacts.ts has
   * no such field, and a scan of run muc2joffe506's sprint artifacts for a 40-hex
   * string found none). Declared at THIS scope, not inside that pass, because the
   * goal gate runs after the pass returns; re-assignment across verify-fix rounds
   * writes the same value.
   *
   * Null when no baseline was captured — `readChangeDiff` then uses its bounded
   * fallback range, which is still not a one-commit window.
   *
   * It is a RUN base, not a per-sprint one, so from sprint 2 on it also covers
   * earlier sprints' commits. That is the safe direction for a gate:
   * over-inclusion costs at worst one iteration, under-inclusion is the rubber
   * stamp measured in goal-contradiction-gate.ts.
   */
  goalGateBaseCommit: string | null;
  // The sprint's verify outcome after Step 5's pass and fix loop; Steps 5b-5c may
  // still downgrade `verifyVerdict` and append to `verifyResult.error`.
  verifyResult: ToolResult;
  verifyVerdict: VerifyVerdict;
  recipeFromVerify: VerifyRecipe | null;
  // S4's record of the verify-fix loop (rounds, stop reason), read by Step 8 and C5.
  verifyFixRecord: SprintVerifyFixRecord | undefined;
}

/**
 * A fresh state for one sprint. The verify fields are written unconditionally by
 * Step 5 before any step reads them, so their initial values here are never observed.
 */
export function createSprintState(): SprintState {
  return {
    planArtifact: null,
    residualPlanDeviations: [],
    unfinishedTasks: [],
    floorMustFixNote: undefined,
    floorDeltaFinal: undefined,
    floorChecksFinal: undefined,
    floorDetailFinal: undefined,
    structureCheckFinal: undefined,
    goalGateBaseCommit: null,
    verifyResult: { success: false },
    verifyVerdict: "UNKNOWN",
    recipeFromVerify: null,
    verifyFixRecord: undefined,
  };
}

/** The stages a sprint reports through `sprint-stage` events and `sprint_stage` UI rows. */
type SprintStageName = "planning" | "implementation" | "verification" | "judgment";

/**
 * Emit one event to the agent-mode runtime (`globalThis.__muonroiAgentRuntime`); a no-op
 * outside agent mode. Best-effort: a delivery failure must never fail a sprint, so it is
 * logged at debug level and dropped. It was six bare `catch {}` blocks in runSprint.
 */
export function emitAgentRuntimeEvent(event: { t: "event"; kind: string } & Record<string, unknown>): void {
  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent(event);
  } catch (err) {
    logger.debug("orchestrator", `[sprint-runner] agent-runtime event "${event.kind}" was not delivered`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** A sprint stage's entry: the agent-runtime `sprint-stage` event, then its UI-interaction row. */
export function emitSprintStage(ctx: DriverContext, sprintN: number, stage: SprintStageName): void {
  emitAgentRuntimeEvent({ t: "event", kind: "sprint-stage", sprintIndex: sprintN, stage, runId: ctx.runId });
  logUIInteraction(ctx.sessionId, {
    subtype: "sprint_stage",
    data: { sprintIndex: sprintN, stage, runId: ctx.runId },
  });
}
