import { writeSprintVerifyFix } from "../flow/run-artifacts.js";
import type { StreamChunk, VerifyRecipe } from "../types/index.js";
import { logger } from "../utils/logger.js";
import type { VerifyAgentLike } from "../verify/orchestrator.js";
import { emitSprintStage, type SprintEnv, type SprintState } from "./sprint-state.js";
import { runDeterministicFloorOnly, runVerifyAndFloorPass, type VerifyPassEnv } from "./sprint-verify-pass.js";
import { runVerifyFixLoop } from "./verify-fix-loop.js";

/**
 * Step 5: verify, then give the sprint a bounded chance to fix what the floor found.
 * Leaves the final outcome in `state` (verify fields, floor evidence, fix-loop record).
 */
export async function* runVerifyStage(
  env: SprintEnv,
  state: SprintState,
  verifyAgent: VerifyAgentLike,
  verifyRecipe: VerifyRecipe | null,
  planSynthesis: string,
): AsyncGenerator<StreamChunk, void, unknown> {
  const { sprintN, ctx, cwd } = env;
  // ── Step 5: Verify stage ──────────────────────────────────────────────────
  yield { type: "content", content: `\n## Sprint ${sprintN} — Verification\n` };

  const passEnv: VerifyPassEnv = { sprintN, ctx, cwd, verifyAgent, verifyRecipe };
  const initialVerifyPass = yield* runVerifyAndFloorPass(passEnv, state, "");
  state.verifyResult = initialVerifyPass.verifyResult;
  state.verifyVerdict = initialVerifyPass.verifyVerdict;
  state.recipeFromVerify = initialVerifyPass.recipeFromVerify;
  if (initialVerifyPass.floorMustFixNote) state.floorMustFixNote = initialVerifyPass.floorMustFixNote;
  if (initialVerifyPass.structureCheck) state.structureCheckFinal = initialVerifyPass.structureCheck;
  state.floorDeltaFinal = initialVerifyPass.floorDelta;
  state.floorChecksFinal = initialVerifyPass.floorChecks;
  state.floorDetailFinal = initialVerifyPass.floorDetail;

  // ── S4 — bounded verify -> fix -> re-verify loop ─────────────────────────
  // A FAIL used to go straight to judgment, and the NEXT sprint re-planned from
  // scratch instead of fixing the break — live run mu54vrme4c87: two sprints,
  // both `engineering_floor: zero_coverage` (a package downgrade this run made
  // broke the build; new projects were never registered in the solution), and
  // neither sprint attempted a fix. This gives THIS sprint a bounded chance to
  // fix what the floor just found — skipping the user's own pre-existing
  // breakage — before judgment ever sees the failure. Opt out with
  // MUONROI_IDEAL_VERIFY_FIX_ROUNDS=0.
  const verifyFixStartedAtIso = new Date().toISOString();
  const verifyFixOpenTasks =
    state.planArtifact && state.planArtifact.source !== "none"
      ? state.planArtifact.tasks.filter((t) => t.status !== "done").map((t) => `[${t.id}] ${t.title}`)
      : [];
  try {
    const fixLoop = yield* runVerifyFixLoop({
      sprintN,
      planSynthesis,
      openTasks: verifyFixOpenTasks,
      fixModelId: ctx.sessionModelId,
      runIsolatedTask: ctx.runIsolatedTask,
      initial: {
        verifyResult: state.verifyResult,
        verifyVerdict: state.verifyVerdict,
        recipeFromVerify: state.recipeFromVerify,
        floorDelta: initialVerifyPass.floorDelta,
        floorChecks: initialVerifyPass.floorChecks,
        floorDetail: initialVerifyPass.floorDetail,
        floorMustFixNote: initialVerifyPass.floorMustFixNote,
        structureCheck: initialVerifyPass.structureCheck,
      },
      runVerifyPass: (roundLabel) => runVerifyAndFloorPass(passEnv, state, roundLabel),
      // D2 — the cheap deterministic re-check: reuses `runDeterministicFloorOnly`,
      // the SAME floor call `runVerifyAndFloorPass` above uses, so a round that
      // is still failing deterministically never pays for another verify
      // sub-agent turn. A throw here is inconclusive, not a failure to
      // propagate — the loop falls back to a full pass for that round.
      runFloorRecheck: async (roundLabel) => {
        try {
          const floor = await runDeterministicFloorOnly(passEnv);
          let floorMustFixNoteLocal: string | undefined;
          if (floor.delta) {
            const { describeBuildMustFix } = await import("./verify-baseline.js");
            const mustFix = describeBuildMustFix(floor.delta);
            if (mustFix) floorMustFixNoteLocal = mustFix;
          }
          return {
            ranOk: floor.verdict !== "unavailable",
            floorDelta: floor.delta,
            floorChecks: floor.checks,
            floorDetail: floor.detail,
            floorMustFixNote: floorMustFixNoteLocal,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.error(
            "orchestrator",
            `[sprint-runner] verify-fix cheap floor re-check threw (sprint ${sprintN}, run ${ctx.runId}, ${roundLabel}): ${message}`,
            {
              operation: "runFloorRecheck",
              runId: ctx.runId,
              sprintN,
              roundLabel,
              stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
            },
          );
          return { ranOk: false };
        }
      },
      // S4 fix — this was previously never wired, so nothing could stop the
      // loop in production. `ctx.abortSignal` is the run's real abort signal
      // (`this.abortController.signal`, threaded from `orchestrator.ts`
      // through `DriverContext` — see `product-loop/types.ts`), the SAME
      // controller that already gates `ctx.runIsolatedTask`.
      abortSignal: ctx.abortSignal,
      onRoundStart: (_round) => {
        // The fixer edits code — the same class of work as the sprint's main
        // implementation stage. No new harness stage kind was added for this;
        // "implementation" is the existing value that fits.
        // `round` has no field on SprintStagePayload — the per-round detail is
        // already visible via the `[verify-fix] Round N: …` transcript chunks
        // this loop yields, so nothing is lost by not threading it through here.
        emitSprintStage(ctx, sprintN, "implementation");
      },
    });
    state.verifyResult = fixLoop.final.verifyResult;
    state.verifyVerdict = fixLoop.final.verifyVerdict;
    state.recipeFromVerify = fixLoop.final.recipeFromVerify;
    if (fixLoop.final.floorMustFixNote) state.floorMustFixNote = fixLoop.final.floorMustFixNote;
    if (fixLoop.final.structureCheck) state.structureCheckFinal = fixLoop.final.structureCheck;
    // The loop's final pass supersedes the initial one — a round that fixed the
    // build must not leave the end-of-sprint message quoting the stale break.
    if (fixLoop.final.floorDelta) state.floorDeltaFinal = fixLoop.final.floorDelta;
    if (fixLoop.final.floorChecks) state.floorChecksFinal = fixLoop.final.floorChecks;
    if (fixLoop.final.floorDetail) state.floorDetailFinal = fixLoop.final.floorDetail;
    state.verifyFixRecord = {
      version: 1,
      sprintN,
      runId: ctx.runId,
      enabled: fixLoop.enabled,
      triggered: fixLoop.triggered,
      skippedReason: fixLoop.skippedReason,
      rounds: fixLoop.rounds,
      stopReason: fixLoop.stopReason,
      fixModelId: ctx.sessionModelId,
      // Re-running the S3b per-task reviewer costs another LLM call, so the fix
      // loop does not re-run it — task status still reflects the pre-fix
      // review. Recorded so the decision is auditable, not silently skipped.
      taskStatusRefresh: {
        ran: false,
        reason:
          "re-running the plan-adherence per-task reviewer costs another LLM call; skipped — task status reflects the pre-fix review only",
      },
      startedAt: verifyFixStartedAtIso,
      finishedAt: new Date().toISOString(),
    };
    await writeSprintVerifyFix(ctx.flowDir, ctx.runId, state.verifyFixRecord);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[sprint-runner] verify-fix loop failed (sprint ${sprintN}): ${message}`, {
      stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
    });
    state.verifyFixRecord = {
      version: 1,
      sprintN,
      runId: ctx.runId,
      enabled: true,
      triggered: false,
      rounds: [],
      stopReason: "error",
      fixModelId: ctx.sessionModelId,
      startedAt: verifyFixStartedAtIso,
      finishedAt: new Date().toISOString(),
      errorMessage: message,
    };
    await writeSprintVerifyFix(ctx.flowDir, ctx.runId, state.verifyFixRecord);
  }

  // S6 — persist the project-registration check's final result as its own
  // small artifact (`sprints/<n>-structure.json`), separate from
  // `<n>-verify-fix.json`: that file's schema (SprintVerifyFixRecord) is owned
  // by the S4 loop's own bookkeeping (rounds/stopReason/taskStatusRefresh), and
  // folding a second, independently-evolving concern into it would couple two
  // artifacts that should stay separately inspectable and testable — the same
  // reasoning that already gives plan-adherence its own `<n>-adherence.json`
  // beside it. Best-effort: a write failure is logged and never derails the
  // sprint, same discipline as every other sprint artifact write.
  if (state.structureCheckFinal) {
    try {
      const { writeSprintStructure } = await import("../flow/run-artifacts.js");
      await writeSprintStructure(ctx.flowDir, ctx.runId, sprintN, state.structureCheckFinal);
    } catch (err) {
      console.error(
        `[sprint-runner] could not persist the project-registration check record (sprint ${sprintN}, run ${ctx.runId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
