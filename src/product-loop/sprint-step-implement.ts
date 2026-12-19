/**
 * src/product-loop/sprint-step-implement.ts
 *
 * runSprint Step 4 (implement the plan) and Step 4b (the completeness re-check).
 * Moved verbatim out of runSprint (phase 2, docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md).
 * Never imports ./sprint-runner.js.
 */

import { prependDecisionsLock, readDecisionsLock } from "../council/decisions-lock.js";
import { phaseDone, phaseError, phaseStart } from "../council/phase-events.js";
import type { StreamChunk } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { idealTrace } from "./ideal-trace.js";
import { forwardNestedTurn } from "./nested-turn.js";
import {
  getImplIdleTimeoutMs,
  getIsolatedImplCeilingMs,
  getIsolatedImplIdleTimeoutMs,
  IMPL_EXECUTION_DIRECTIVE,
  type IsolatedImplTimeoutCause,
  IsolatedImplTimeoutError,
  logSprintImplError,
  resolveImplFailureReason,
  runIsolatedImplWithDeadline,
  shouldUseIsolatedImpl,
  withImplIdleWatchdog,
} from "./sprint-impl-stage.js";
import { buildTaskChecklistBlock } from "./sprint-plan-artifact.js";
import { computeMissingPlanTargets, detectExistingPlanTargets, getImplRecheckEnabled } from "./sprint-plan-support.js";
import { emitSprintStage, type SprintEnv, type SprintState } from "./sprint-state.js";

/**
 * Step 4: hand the plan (plus locked decisions, files already on disk and the task
 * checklist from `state.planArtifact`) to the implementer — an isolated, budget-capped
 * sub-agent when the driver wires one, else the host loop under an idle watchdog.
 * Throws when the implementation failed, after persisting why.
 */
export async function* runImplementStage(
  env: SprintEnv,
  state: SprintState,
  planSynthesis: string,
  planQualityNote: string,
): AsyncGenerator<StreamChunk, void, unknown> {
  const { sprintN, ctx, runDir, cwd } = env;
  // ── Step 4: Implement stage — pipe plan through host process loop ─────────
  idealTrace("sprint.implementation.enter", { runId: ctx.runId, sprintN, planSynthesisLen: planSynthesis.length });
  yield { type: "content", content: `\n## Sprint ${sprintN} — Implementation\n` };
  const implPhaseId = `sprint-${sprintN}-implementation`;
  const implStartedAt = Date.now();
  yield phaseStart({
    phaseId: implPhaseId,
    kind: "sprint_stage",
    label: `Sprint ${sprintN} — Implementation`,
    detail: planSynthesis.trim() ? "Orchestrator executing sprint plan" : "Skipped — no plan synthesis",
    startedAt: implStartedAt,
  });
  // 2.5b — implementation stage entry
  emitSprintStage(ctx, sprintN, "implementation");
  // Defect fix (2026-07-08): the raw plan synthesis is a DECLARATIVE design
  // document ("## Agreed Architecture / Function Signatures / Acceptance
  // Criteria"). Passed verbatim as the orchestrator message it reads as
  // something to discuss, so the impl turn narrated the plan back as markdown
  // (finishReason "stop", zero edits) instead of applying it — observed live on
  // the flow-core migration. Prepend an explicit execution directive (module-level
  // IMPL_EXECUTION_DIRECTIVE) so the PIL classifier routes it to the
  // implement/edit path, not the respond path.
  // C2: Pre-impl gate — read decisions.lock.md and prepend to implementation prompt.
  // When lock file is missing (greenfield / no council with runDir), pass-through unchanged.
  let implPrompt = planSynthesis.trim() ? IMPL_EXECUTION_DIRECTIVE + planSynthesis + planQualityNote : planSynthesis;
  try {
    const lockContent = await readDecisionsLock(runDir);
    if (lockContent) {
      // Prepend the lock to the DIRECTIVE-carrying implPrompt, NOT the bare
      // planSynthesis. Passing planSynthesis here (the original 2026-07-08 C2
      // gate bug) silently dropped IMPL_EXECUTION_DIRECTIVE + its
      // SPRINT_EXECUTION_MARKER, so every council-backed sprint (a lock always
      // exists once the council ran) reached the orchestrator as a bare design
      // doc: the impl turn narrated the plan instead of executing it, classified
      // taskType=null (4_096 output cap), then wedged on finishReason:"length".
      implPrompt = prependDecisionsLock(implPrompt, lockContent);
      yield {
        type: "content",
        content: "\n> [decisions.lock.md] Locked decisions prepended to implementation prompt.\n",
      };
    }
  } catch (err) {
    // Fail-open: a lock read failure must not block implementation; surface it.
    logger.warn("orchestrator", "[sprint-runner] decisions lock read failed — implementing without it", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Wave 3 (2026-07-08): the impl turn was blind to files a prior sprint/run had
  // already created, so it re-created them from scratch. Tell it which of the
  // plan's OWN named target files already exist on disk so it reads + continues
  // them instead of re-scaffolding. Empty on greenfield (nothing exists yet).
  if (planSynthesis.trim()) {
    const existingTargets = await detectExistingPlanTargets(planSynthesis, cwd);
    if (existingTargets.length > 0) {
      implPrompt = `${implPrompt}\n\n--- FILES ALREADY PRESENT ON DISK (prior-sprint work — READ and CONTINUE these; do NOT recreate them from scratch) ---\n${existingTargets
        .map((f) => `- ${f}`)
        .join("\n")}\n`;
      yield {
        type: "content",
        content: `\n> [continuation] ${existingTargets.length} plan target file(s) already exist — instructed to continue, not recreate.\n`,
      };
    }
  }

  // S3b — append the sprint's task checklist LAST, after every other prompt
  // addition above, so the model sees the full plan/context first and the
  // ordered work list last. `source === "none"` (no tasks known — including
  // every empty-plan case) leaves `implPrompt` byte-identical to pre-S3b:
  // `buildTaskChecklistBlock` returns an empty block for an empty task list,
  // so this is a no-op rather than a conditional the caller has to reason
  // about twice.
  if (state.planArtifact && state.planArtifact.source !== "none" && state.planArtifact.tasks.length > 0) {
    const { block: taskChecklistBlock, notes: taskChecklistNotes } = buildTaskChecklistBlock(state.planArtifact.tasks);
    if (taskChecklistBlock) {
      implPrompt = `${implPrompt}${taskChecklistBlock}`;
      yield {
        type: "content",
        content: `\n> [task-checklist] ${state.planArtifact.tasks.length} sprint task(s) queued for this sprint, in topological order.\n`,
      };
      if (taskChecklistNotes.length > 0) {
        yield {
          type: "content",
          content: `\n> [task-checklist] ${taskChecklistNotes.length} ordering note(s): ${taskChecklistNotes.join("; ")}\n`,
        };
      }
    }
  }

  let implError: string | null = null;
  let implErrorStack: string | undefined;
  let implTimeoutCause: IsolatedImplTimeoutCause | undefined;
  if (ctx.processMessageFn && implPrompt.trim()) {
    const useIsolated = shouldUseIsolatedImpl(!!ctx.runIsolatedTask);
    try {
      if (useIsolated && ctx.runIsolatedTask) {
        // ISOLATED path — run the sprint plan in a fresh, budget-capped child
        // context that does NOT inherit the council-debate history. This is the
        // fix for the ctx-overflow wedge: the sub-agent starts near-empty, has
        // full tool access (edit/bash), compacts independently in-loop, and
        // returns a compact ToolResult (its tool clutter is absorbed, not piped
        // into the parent). No stream to watchdog — the sub-agent has its own
        // stall + no-forward-progress guards (stall-watchdog.ts).
        yield {
          type: "content",
          content:
            "\n> [isolated impl] Executing the sprint in a fresh sub-agent context " +
            "(anti-overflow: does not inherit the debate history).\n",
        };
        // Plan-fidelity fix: allow the implementation turn to run on a stronger
        // model than the cheap session tier (which failed to faithfully follow a
        // rich plan). Opt-in via MUONROI_IDEAL_IMPL_MODEL; defaults to the session
        // model so the cheap-model philosophy stays the default.
        const implModelId = process.env.MUONROI_IDEAL_IMPL_MODEL?.trim() || ctx.sessionModelId;
        if (implModelId !== ctx.sessionModelId) {
          yield {
            type: "content",
            content: `\n> [impl-model] Running implementation on ${implModelId} (override of session model ${ctx.sessionModelId}).\n`,
          };
        }
        // TWO bounds on the isolated turn: a SILENCE budget (measured from the
        // child's last activity notification) and an absolute ceiling behind
        // it. It was a single flat 15-min budget until run mtv9v1xu7615 hit it
        // at 900.0s with 196 activity events on record and the last one 0.8s
        // earlier — a working child, cut mid-sprint. (Correction to an earlier
        // comment here: the isolated path DOES have a per-chunk stall guard —
        // stream-runner.ts arms createStallWatchdog with both an any-chunk and
        // a no-forward-progress timer. What it lacked was an OUTER bound that
        // cancels, and the first one shipped was a wall clock.)
        // Losing either race aborts the child instead of orphaning it, and the
        // rejection becomes a phaseError via the try/catch below.
        // See runIsolatedImplWithDeadline / withIsolatedImplDeadline.
        const result = await runIsolatedImplWithDeadline({
          runIsolatedTask: ctx.runIsolatedTask,
          request: {
            agent: "general",
            description: `Sprint ${sprintN} implementation`,
            prompt: implPrompt,
            modelId: implModelId,
          },
          totalMs: getIsolatedImplCeilingMs(),
          idleMs: getIsolatedImplIdleTimeoutMs(),
          sprintN,
        });
        if (!result.success) {
          implError = resolveImplFailureReason(result);
        } else if (result.output?.trim()) {
          yield { type: "content", content: `\n${result.output.trim()}\n` };
        }
      } else {
        const implGen = ctx.processMessageFn(implPrompt);
        // Guard the impl turn with an idle-chunk watchdog so a post-finish
        // orchestrator hang surfaces as a phaseError instead of a silent wedge.
        // forwardNestedTurn strips the turn's `done` — it is the TURN's
        // terminator, and forwarding it ended the whole /ideal run (run
        // mtwnfp8p3869). A turn that ENDED in failure fails this stage, the same
        // outcome the isolated path already gives a stalled or thrown child
        // (`!result.success` → implError above; stream-runner.ts:1230, :1316).
        const implTurn = yield* forwardNestedTurn(withImplIdleWatchdog(implGen, getImplIdleTimeoutMs(), sprintN));
        if (implTurn.failure) {
          implError = `implementation turn ended in failure: ${implTurn.failure}`;
          console.error(`[sprint-runner] ${implError} (sprint ${sprintN}, run ${ctx.runId})`);
        }
      }
    } catch (e) {
      implError = e instanceof Error ? e.message : String(e);
      implErrorStack = e instanceof Error ? e.stack?.split("\n").slice(0, 4).join(" | ") : undefined;
      // Carried as a field, not re-derived from the message text.
      implTimeoutCause = e instanceof IsolatedImplTimeoutError ? e.timeoutCause : undefined;
      // No-Silent-Catch: the finally below surfaces a phaseError chunk, but log
      // here too so the hang/failure is diagnosable from stderr / MUONROI logs.
      // Persisting happens at the single convergence point below — a thrown
      // error and a `!result.success` return must not log differently.
      console.error(`[sprint-runner] implementation stage failed (sprint ${sprintN}, run ${ctx.runId}): ${implError}`);
    } finally {
      // A3 FIX: phaseDone for implementation MUST always fire, even when
      // processMessageFn throws mid-stream (e.g. /flow executor fails after
      // writing some files). Without the finally guard the TUI phase timeline
      // shows "Implementation" stuck in "active" state forever.
      if (implError) {
        yield phaseError({
          phaseId: implPhaseId,
          kind: "sprint_stage",
          label: `Sprint ${sprintN} — Implementation`,
          startedAt: implStartedAt,
          errorMessage: implError,
        });
      } else {
        yield phaseDone({
          phaseId: implPhaseId,
          kind: "sprint_stage",
          label: `Sprint ${sprintN} — Implementation`,
          startedAt: implStartedAt,
        });
      }
    }
  } else {
    yield {
      type: "content",
      content: "\n> Implementation step skipped (no processMessageFn or empty plan).\n",
    };
    yield phaseDone({
      phaseId: implPhaseId,
      kind: "sprint_stage",
      label: `Sprint ${sprintN} — Implementation`,
      startedAt: implStartedAt,
    });
  }
  if (implError) {
    // The ONE place both failure shapes converge. The catch above handles a
    // thrown error; a `!result.success` return never reaches it and instead
    // falls through to here — which is why persisting from inside the catch
    // recorded nothing for the two runs that actually failed. This throw
    // escapes to the UI's loop-level catch (use-app-logic.tsx), which renders
    // the message but persists only {reason, trigger, sprintN} — no text. So
    // this is the last point at which the reason still exists.
    logSprintImplError(ctx, {
      sprintN,
      message: implError,
      stack: implErrorStack,
      implModelId: process.env.MUONROI_IDEAL_IMPL_MODEL?.trim() || ctx.sessionModelId,
      elapsedMs: Date.now() - implStartedAt,
      isolated: shouldUseIsolatedImpl(!!ctx.runIsolatedTask),
      ...(implTimeoutCause ? { timeoutCause: implTimeoutCause } : {}),
    });
    throw implTimeoutCause ? new IsolatedImplTimeoutError(implError, implTimeoutCause) : new Error(implError);
  }
}

/**
 * Step 4b: one focused follow-up turn when plan-named target files are still missing
 * on disk after Step 4. Never fails the sprint — verify remains the gate.
 */
export async function* runCompletenessRecheck(
  env: SprintEnv,
  planSynthesis: string,
): AsyncGenerator<StreamChunk, void, unknown> {
  const { sprintN, ctx, cwd } = env;
  // ── Step 4b: 4A completeness re-check ─────────────────────────────────────
  // The impl turn can "finish" (finishReason stop) with plan action items
  // unaddressed — narrated but not applied. Rather than an unconditional
  // (2-3x cost) reviewer pass, spend ONE focused follow-up turn ONLY when
  // plan-named target files are provably still missing on disk. No missing
  // targets ⇒ no extra turn (the resume/migration case where the targets already
  // exist is a no-op). A re-check failure never fails the sprint — the primary
  // impl already succeeded and verify/tests are the real gate.
  if (ctx.processMessageFn && getImplRecheckEnabled() && planSynthesis.trim()) {
    const missing = await computeMissingPlanTargets(planSynthesis, cwd);
    if (missing.length > 0) {
      idealTrace("sprint.implementation.recheck", { runId: ctx.runId, sprintN, missing: missing.length });
      const recheckPhaseId = `sprint-${sprintN}-impl-recheck`;
      const recheckStartedAt = Date.now();
      yield phaseStart({
        phaseId: recheckPhaseId,
        kind: "sprint_stage",
        label: `Sprint ${sprintN} — Completeness re-check`,
        detail: `${missing.length} plan target(s) still missing — finishing`,
        startedAt: recheckStartedAt,
      });
      const recheckPrompt =
        "The sprint plan named these target files but they DO NOT exist on disk yet — the sprint is NOT " +
        "finished. Create/complete each one NOW using your file-edit tools. Do NOT explain or re-plan; " +
        "make the edits.\n" +
        missing.map((f) => `- ${f}`).join("\n") +
        "\n";
      let recheckErr: string | null = null;
      try {
        const recheckGen = ctx.processMessageFn(recheckPrompt);
        // Measured, run mtwnfp8p3869: this turn was forked into a sub-session and
        // killed by the turn watchdog at 08:41:14; its `error` then `done` were
        // forwarded verbatim and the `done` ended the whole /ideal run. Strip the
        // terminator, keep the error visible, and close this stage as FAILED
        // rather than `done` — it did not finish. Still not a sprint failure (see
        // the Step 4b note above): verify remains the gate.
        const recheckTurn = yield* forwardNestedTurn(withImplIdleWatchdog(recheckGen, getImplIdleTimeoutMs(), sprintN));
        if (recheckTurn.failure) {
          recheckErr = `completeness re-check turn ended in failure: ${recheckTurn.failure}`;
          console.error(`[sprint-runner] ${recheckErr} (sprint ${sprintN}, run ${ctx.runId})`);
        }
      } catch (e) {
        recheckErr = e instanceof Error ? e.message : String(e);
        console.error(
          `[sprint-runner] impl completeness re-check failed (sprint ${sprintN}, run ${ctx.runId}): ${recheckErr}`,
        );
      } finally {
        if (recheckErr) {
          yield phaseError({
            phaseId: recheckPhaseId,
            kind: "sprint_stage",
            label: `Sprint ${sprintN} — Completeness re-check`,
            startedAt: recheckStartedAt,
            errorMessage: recheckErr,
          });
        } else {
          yield phaseDone({
            phaseId: recheckPhaseId,
            kind: "sprint_stage",
            label: `Sprint ${sprintN} — Completeness re-check`,
            startedAt: recheckStartedAt,
          });
        }
      }
      const stillMissing = await computeMissingPlanTargets(planSynthesis, cwd);
      idealTrace("sprint.implementation.recheck.after", {
        runId: ctx.runId,
        sprintN,
        stillMissing: stillMissing.length,
      });
      if (stillMissing.length > 0) {
        yield {
          type: "content",
          content: `\n> [completeness] ${stillMissing.length} plan target(s) still missing after re-check — deferring to verify.\n`,
        };
      }
    }
  }
}
