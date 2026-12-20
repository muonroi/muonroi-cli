/**
 * `/ideal resume [runId]`: pick the run (newest incomplete when none is named),
 * refuse unusable or aborted ones while naming the alternatives, claim the
 * workspace focus, mark a crashed in-flight sprint, finish an interrupted
 * council debate, apply the undebated-criteria gate, then re-enter a sprint
 * driver with the reconstructed history.
 *
 * One job: re-enter an existing run where it stopped.
 */
import * as path from "node:path";
import { readDebateCheckpoint } from "../council/debate-checkpoint.js";
import { logRunInteraction } from "../council/interaction-sink.js";
import { fireAndForgetPhaseOutcome } from "../ee/phase-outcome.js";
import { parseResumeDigest } from "../flow/run-artifacts.js";
import { loadRun } from "../flow/run-manager.js";
import type { StreamChunk } from "../types/index.js";
import { claimActiveRunSlot, inspectManifest, markIterationCrashed, readIterations } from "./artifact-io.js";
import { announceDriverBail, buildBacklogAndSprintPlan, loadProductSpec } from "./council-handoff.js";
import { type DriverContext, type DriverResult, runLoopDriver } from "./loop-driver.js";
import { runPhasesPath } from "./phase-path.js";
import type { ProductLoopOptions, ProductLoopResult, RunIdSink } from "./product-loop-options.js";
import { resolveRoleAssignments } from "./role-assignments.js";
import { describeResumableAlternatives, findLatestIncompleteRun } from "./run-catalog.js";
import { drainSprints } from "./sprint-drain.js";
import { enforceUndebatedCriteriaGate, undebatedHaltDetail } from "./undebated-criteria-gate.js";

export async function* runResume(
  opts: ProductLoopOptions,
  runIdSink?: RunIdSink,
): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  // B — bare `/ideal resume` (no runId): auto-detect the newest incomplete run.
  let resolvedRunId = opts.runId;
  if (!resolvedRunId) {
    const latest = await findLatestIncompleteRun(opts.flowDir);
    if (!latest) {
      yield {
        type: "content",
        content: 'No incomplete run to resume. Start one with /ideal "<idea>".\n',
      } as StreamChunk;
      return { runId: "", stage: "error", success: false, reason: "no_incomplete_run" };
    }
    resolvedRunId = latest.id;
    yield {
      type: "content",
      content: `Resuming latest incomplete run ${resolvedRunId}: ${latest.idea.slice(0, 60)}\n`,
    } as StreamChunk;
  }
  // Every one of the three dead ends below is reached AFTER the flow directory
  // has been enumerated, so each one already knows which runs are resumable.
  // Saying only "Manifest missing for <id>" threw that away: the user was left
  // to guess, while the run they wanted sat one line away from being named.
  // Nothing is auto-selected — the ids are printed for the user to retype.
  const run = await loadRun(opts.flowDir, resolvedRunId);
  if (!run) {
    const hint = await describeResumableAlternatives(opts.flowDir, resolvedRunId);
    yield { type: "content", content: `Run not found: ${resolvedRunId}\n${hint}\n` } as StreamChunk;
    return { runId: resolvedRunId, stage: "error", success: false, reason: "not_found" };
  }
  const inspection = await inspectManifest(opts.flowDir, resolvedRunId);
  const manifest = inspection.manifest;
  if (!manifest) {
    const detail = inspection.defect?.detail ?? "manifest unusable";
    const created = inspection.createdAt ? ` (run directory created ${inspection.createdAt.toISOString()})` : "";
    const hint = await describeResumableAlternatives(opts.flowDir, resolvedRunId);
    yield {
      type: "content",
      content: `Cannot resume ${resolvedRunId}: ${detail}${created}.\n${hint}\n`,
    } as StreamChunk;
    return { runId: resolvedRunId, stage: "error", success: false, reason: "manifest_missing" };
  }
  if (manifest.aborted) {
    const hint = await describeResumableAlternatives(opts.flowDir, resolvedRunId);
    yield {
      type: "content",
      content: `Run ${resolvedRunId} was aborted; cannot resume.\n${hint}\n`,
    } as StreamChunk;
    return { runId: resolvedRunId, stage: "halted", success: false, reason: "aborted" };
  }

  // Past every guard above, so this run has a usable manifest and is not
  // aborted — i.e. it owns the workspace focus exactly as a fresh run does.
  //
  // `runHotPath` (run-hot-path.ts) and `runMaintain` (run-maintain.ts) already claimed the pointer;
  // resume did NOT, and resume is the path a user takes when a session-boot
  // skeleton is holding the slot. Measured on `qa-platform`: `/ideal status`
  // reported "the next /ideal run takes the pointer over", the user then ran
  // `/ideal resume muc2joffe506`, the run drove correctly for 12 minutes — and
  // `.muonroi-flow/state.md` still read `muc126520fb1`, so every reader of the
  // Active Run slot (pil/layer5-context.ts:67, orchestrator/flow-resume.ts:42,
  // ui/slash/{compact,clear}.ts, flow/warning-persist.ts:65) kept seeing the
  // skeleton. The claim is conditional in the same way, so resuming can never
  // steal the slot from another real run.
  await claimActiveRunSlot(opts.flowDir, resolvedRunId).catch((err) => {
    console.error(
      `[ideal] could not claim the Active Run pointer for ${resolvedRunId} on resume: ${(err as Error)?.message}`,
    );
  });

  // Surface the Resume Digest so the user sees where the run stopped and what
  // resuming will do — the whole point of giving the digest real content.
  {
    const digest = parseResumeDigest(run.state.sections.get("Resume Digest"));
    if (digest) {
      yield {
        type: "content",
        content: `> Resume Digest — stage: ${digest.stage}${typeof digest.sprintN === "number" ? ` (sprint ${digest.sprintN})` : ""} · next: ${digest.nextAction || "—"}\n`,
      } as StreamChunk;
    }
  }

  // Detect crashed in-flight sprint: an iterations.md entry without a closing
  // Verify line is treated as crashed. Our schema always writes the Verify line
  // before returning, so an iteration is "in-flight" iff the file has a Sprint
  // heading but no matching Verify field. readIterations skips malformed
  // entries — so we mark the highest sprint number as crashed regardless.
  const iters = await readIterations(opts.flowDir, resolvedRunId);
  let nextSprint = iters.length + 1;
  if (iters.length > 0) {
    const last = iters[iters.length - 1]!;
    if (!last.lastVerifyResult || last.lastVerifyResult === "UNKNOWN") {
      await markIterationCrashed(opts.flowDir, resolvedRunId, last.sprintN);
      nextSprint = last.sprintN; // retry with retryOf metadata
      yield {
        type: "content",
        content: `Detected crashed sprint ${last.sprintN}; restarting fresh.\n`,
      } as StreamChunk;
    }
  }

  // Fire EE phase-outcome=resumed (extension landed in 13-05).
  try {
    fireAndForgetPhaseOutcome({
      sessionId: resolvedRunId,
      phaseName: `sprint-${Math.max(1, nextSprint - 1)}`,
      outcome: "resumed" as any,
    });
  } catch {
    /* non-fatal */
  }

  // Resume into sprint loop with reconstructed history + manifest flags.
  const ctx: DriverContext = {
    runId: resolvedRunId,
    flowDir: opts.flowDir,
    idea: manifest.idea,
    sessionModelId: opts.sessionModelId,
    llm: opts.llm,
    flags: opts.flags,
    respondToQuestion: opts.respondToQuestion,
    respondToPreflight: opts.respondToPreflight,
    cwd: opts.cwd,
    sessionId: opts.sessionId,
    processMessageFn: opts.processMessageFn,
    runIsolatedTask: opts.runIsolatedTask,
    detectVerifyRecipe: opts.detectVerifyRecipe,
    abortSignal: opts.abortSignal,
  };

  // C-v2 cross-session debate resume — a persisted debate checkpoint means the
  // council debate was interrupted before it ever produced a spec, so the run
  // cannot go straight to sprints (loadProductSpec would return an empty stub).
  // Re-run the council FSM: loop-driver's resume entry skips discovery + the
  // interview and restores the debate from its checkpoint, then scoping writes
  // the spec. This mirrors runStart's phase-1 → phase-2 handoff.
  const runDir = path.join(opts.flowDir, "runs", resolvedRunId);
  const interruptedDebate = await readDebateCheckpoint(runDir);
  if (interruptedDebate) {
    yield {
      type: "content",
      content: `\n> Detected an interrupted council debate (round ${interruptedDebate.roundCount + 1}); resuming it before sprints.\n`,
    } as StreamChunk;
    const driverGen = runLoopDriver(ctx);
    let driverResult: DriverResult | undefined;
    try {
      while (true) {
        const { value, done } = await driverGen.next();
        if (done) {
          driverResult = value as DriverResult;
          break;
        }
        yield value as StreamChunk;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      yield { type: "error", error: true, content: msg } as unknown as StreamChunk;
      return { runId: resolvedRunId, stage: "error", success: false, reason: msg };
    }
    if (!driverResult?.success || driverResult.stage !== "approved") {
      yield* announceDriverBail(driverResult, resolvedRunId);
      return { ...driverResult!, runId: resolvedRunId };
    }
    // Build the sprint plan now that the spec exists (idempotent — skips when
    // backlog.json / sprint-plan.json already exist).
    const resumedSpec = await loadProductSpec(opts.flowDir, resolvedRunId, manifest.idea, manifest.stack);
    const { sprintCount } = await buildBacklogAndSprintPlan({
      flowDir: opts.flowDir,
      runId: resolvedRunId,
      productSpec: resumedSpec,
      ctx,
      sessionModelId: opts.sessionModelId,
      maxSprints: opts.flags.maxSprints,
      onChunk: (chunk) => void chunk,
    });
    yield {
      type: "content",
      content: `\n> Committed: ${sprintCount} sprint${sprintCount === 1 ? "" : "s"} planned. Sprint 1 active.\n`,
    } as StreamChunk;
  }

  // F8b — the undebated-criteria gate, on the path a resume actually takes.
  //
  // Measured 2026-09-10: two `/ideal resume <runId>` runs produced sprint_stage
  // rows from 02:38:04 and NOTHING else — zero phase_start, zero
  // council_message. A resume never re-enters research→scoping, which is where
  // the gate lived, so the gate could not fire on the path that schedules the
  // sprints. That is not a theoretical hole: the sprint plan a resume re-enters
  // is the one whose sprint 2 goal was built on the criterion the council had
  // just reported nobody discussed.
  //
  // This sits after the interrupted-debate branch on purpose. That branch runs
  // the loop-driver, which consults the same gate and records the answer; the
  // call below then finds that answer and honours it instead of asking twice.
  // Every route out of `runResume` into sprint work — phase-orchestrated and
  // legacy alike — passes through here.
  {
    const gate = yield* enforceUndebatedCriteriaGate({
      runDir,
      respondToQuestion: opts.respondToQuestion,
      audit: (data) => {
        try {
          logRunInteraction({ sessionId: opts.sessionId, runId: resolvedRunId }, "council", {
            eventSubtype: "undebated_criteria_gate",
            data: { phase: "resume", runId: resolvedRunId, ...data },
          });
        } catch (err) {
          // Audit trail only — a broken DB must not stop the gate it is
          // recording, but it must not vanish either (No Silent Catch).
          console.error(`[product-loop] undebated gate audit failed: ${(err as Error)?.message}`);
        }
      },
    });
    if (!gate.proceed) {
      const detail = undebatedHaltDetail(gate.undebated);
      yield {
        type: "content",
        content: `\n> Stopping this resume — ${detail}. Take them back to a council before running sprints against them.\n`,
      } as StreamChunk;
      return {
        runId: resolvedRunId,
        stage: "halted",
        success: false,
        reason: "undebated_criteria",
        sprintsRun: 0,
      };
    }
  }

  const productSpec = await loadProductSpec(opts.flowDir, resolvedRunId, manifest.idea, manifest.stack);
  const roleAssignments = opts.roleAssignments ?? (await resolveRoleAssignments(opts.sessionModelId));

  // Subsystem E: phase-orchestrated path (default ON; set MUONROI_PHASE_MODE=0 for legacy).
  if (process.env.MUONROI_PHASE_MODE !== "0") {
    const phaseResult = yield* runPhasesPath({ ctx, productSpec, roleAssignments, runIdSink });
    if (phaseResult !== null) return phaseResult;
    // phaseResult === null means runPhases prerequisites were unavailable; fall through to legacy.
  }

  return yield* drainSprints({
    ctx,
    productSpec,
    roleAssignments,
    history: iters.filter((i) => !i.crashed),
    flags: opts.flags,
    runIdSink,
  });
}
