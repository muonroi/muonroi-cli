/**
 * The legacy sprint loop (MUONROI_PHASE_MODE=0, or the phase path's
 * prerequisites missing): run sprints one after another, carrying each failed
 * sprint's focus into the next, until one ships, halts or throws, sprints stop
 * making progress, or the user's `--max-sprints` is reached.
 *
 * One job: drain sprints to a run result. The phase-orchestrated driver is
 * phase-path.ts.
 */
import * as path from "node:path";
import { logRunInteraction } from "../council/interaction-sink.js";
import { clearWorkspaceFocus } from "../state/active-run.js";
import type { StreamChunk } from "../types/index.js";
import { readManifest, writeManifest } from "./artifact-io.js";
import { fireAutoReport } from "./chat-bridge.js";
import { extractRunToEE } from "./cross-run-memory.js";
import type { ContinueFeedback } from "./feedback-routing.js";
import type { DriverContext } from "./loop-driver.js";
import type { ProductLoopFlags, ProductLoopResult, RunIdSink } from "./product-loop-options.js";
import { polishDelivery } from "./ship-polish.js";
import { createSprintProgressTracker } from "./sprint-progress.js";
import { runSprintTracked } from "./sprint-tracking.js";
import type { IterationState, ProductSpec, RoleSlot } from "./types.js";

/** Drive sprint-runner repeatedly, honoring max-sprints and continue-feedback routing. */
export async function* drainSprints(args: {
  ctx: DriverContext;
  productSpec: ProductSpec;
  roleAssignments: Map<RoleSlot, { modelId: string; provider: string; tier?: string }>;
  history: IterationState[];
  flags: ProductLoopFlags;
  runIdSink?: RunIdSink;
}): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  const { ctx, productSpec, roleAssignments, flags, runIdSink } = args;
  const history = args.history.slice();
  let carryOver: ContinueFeedback | undefined;
  let sprintsRun = 0;

  // No sprint ceiling unless the user typed `--max-sprints N`, and no token budget:
  // `/ideal` has no limits (user decision). The loop ends when a sprint ships,
  // halts or throws — or when sprints stop making progress (sprint-progress.ts).
  const sprintCeiling =
    typeof flags.maxSprints === "number" && Number.isFinite(flags.maxSprints)
      ? flags.maxSprints
      : Number.POSITIVE_INFINITY;
  const progress = createSprintProgressTracker();
  for (let sprintN = history.length + 1; sprintN <= sprintCeiling; sprintN++) {
    let iter: IterationState;
    // Counted at START, not on completion. The sprint that MATTERS most to a
    // post-mortem is the one that died, and a post-completion increment reports
    // it as never having happened — run mtv9v1xu7615 lost its sprint 3 that way
    // (three `sprint_stage` rows, `sprintsRun: 0` in `run-finished`).
    sprintsRun++;
    if (runIdSink) runIdSink.sprintsRun = sprintsRun;
    try {
      // S1: runSprintTracked wraps runSprint verbatim (every yielded chunk,
      // including halt, is forwarded unchanged) and registers the sprint in
      // sprint-plan.json + moves tasks.json statuses around it — see
      // sprint-tracking.ts.
      const sprintGen = runSprintTracked({
        sprintN,
        ctx,
        productSpec,
        roleAssignments,
        history,
        carryOver,
      });
      let result: IterationState | undefined;
      while (true) {
        const step = await sprintGen.next();
        if (step.done) {
          result = step.value as IterationState;
          break;
        }
        // Site 2 — forward halt chunk to UI, mark stage halted, stop iteration.
        if (step.value && (step.value as StreamChunk).type === "halt") {
          yield step.value as StreamChunk;
          const haltReason = (step.value as StreamChunk).haltChunk?.reason ?? "no_recipe";
          const manifest = await readManifest(ctx.flowDir, ctx.runId);
          if (manifest) {
            await writeManifest(ctx.flowDir, ctx.runId, {
              ...manifest,
              verdict: { pass: false, score: 0, reason: haltReason, failedCondition: undefined as any },
            });
          }
          // B2: auto-fire halt notification; B1: clear active-run.
          try {
            const { productSlug: deriveSlug } = await import("./product-identity.js");
            const slug = deriveSlug(productSpec.idea);
            fireAutoReport("sprint-halt", { runId: ctx.runId, flowDir: ctx.flowDir, productSlug: slug, haltReason });
            clearWorkspaceFocus();
          } catch {
            /* best-effort */
          }
          return {
            runId: ctx.runId,
            stage: "halted",
            success: false,
            reason: haltReason,
            sprintsRun,
          };
        }
        yield step.value as StreamChunk;
      }
      iter = result!;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      yield { type: "content", content: `\n> Sprint ${sprintN} halted: ${msg}\n` } as StreamChunk;
      // Persist the sprint halt so forensics replay surfaces it. CB-1 cost
      // projection breaches (`Halted by circuit breaker: …`) are by far the
      // common case and they previously vanished into TUI scrollback only.
      try {
        const sid = { sessionId: ctx.sessionId, runId: ctx.runId };
        const isCB = msg.startsWith("Halted by circuit breaker");
        logRunInteraction(sid, "council", {
          eventSubtype: "sprint_halt",
          data: {
            runId: ctx.runId,
            sprintN,
            stage: "sprint",
            reason: msg.slice(0, 2000),
            isCircuitBreaker: isCB,
            sprintsRun,
          },
        });
      } catch {
        /* best-effort */
      }
      // Mark manifest as halted (not aborted) so resume can pick up.
      const manifest = await readManifest(ctx.flowDir, ctx.runId);
      if (manifest) {
        await writeManifest(ctx.flowDir, ctx.runId, {
          ...manifest,
          verdict: { pass: false, score: 0, reason: msg, failedCondition: undefined as any },
        });
      }
      // B2: auto-fire halt notification; B1: clear active-run.
      try {
        const { productSlug: deriveSlug } = await import("./product-identity.js");
        const slug = deriveSlug(productSpec.idea);
        fireAutoReport("sprint-halt", { runId: ctx.runId, flowDir: ctx.flowDir, productSlug: slug, haltReason: msg });
        clearWorkspaceFocus();
      } catch {
        /* best-effort */
      }
      return {
        runId: ctx.runId,
        stage: "halted",
        success: false,
        reason: msg,
        sprintsRun,
      };
    }

    history.push(iter);

    // B2: auto-fire sprint-done when judgment stage completes.
    // Compute overall pct from current iteration state.
    try {
      const { productSlug: deriveSlug } = await import("./product-identity.js");
      const slug = deriveSlug(productSpec.idea);
      // Compute overall completion pct across all sprints (rough estimate from criteria).
      const totalCriteria = (iter.criteriaMet ?? 0) + (iter.criteriaPartial ?? 0) + (iter.criteriaUnmet ?? 0);
      const overallPct = totalCriteria > 0 ? Math.round(((iter.criteriaMet ?? 0) / totalCriteria) * 1000) / 10 : 0;
      const verdict = iter.lastVerifyResult === "PASS" ? "pass" : "fail";
      fireAutoReport("sprint-done", {
        runId: ctx.runId,
        flowDir: ctx.flowDir,
        productSlug: slug,
        sprintN,
        pct: overallPct,
        verdict,
      });
    } catch {
      /* best-effort */
    }

    if (iter.stage === "shipped") {
      // Final manifest update + EE pass outcome
      const manifest = await readManifest(ctx.flowDir, ctx.runId);
      if (manifest) {
        await writeManifest(ctx.flowDir, ctx.runId, {
          ...manifest,
          doneAt: new Date(),
          verdict: {
            pass: true,
            score: iter.scoreAfter,
            failedCondition: undefined as any,
            reason: "all_conditions_met",
          },
        });
      }
      // Ship-time delivery polish: scaffold README, fill package.json
      // metadata, write delivery-notes. Idempotent + non-destructive.
      if (ctx.cwd) {
        try {
          const polish = await polishDelivery({
            cwd: ctx.cwd,
            runDir: path.join(ctx.flowDir, "runs", ctx.runId),
            productSpec,
            runId: ctx.runId,
          });
          if (polish.notes.length > 0) {
            yield {
              type: "content",
              content: `\n**Delivery polish:**\n${polish.notes.map((n) => `- ${n}`).join("\n")}\n`,
            } as StreamChunk;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          yield { type: "content", content: `\n_Delivery polish skipped: ${msg}_\n` } as StreamChunk;
        }
      }
      // P1.3: extract run artifacts to EE for cross-run memory. Non-fatal —
      // EE client absorbs failures into the offline queue.
      // P1.6: log telemetry for the extract outcome.
      if (ctx.cwd) {
        const eeResult = await extractRunToEE(ctx.flowDir, ctx.runId, ctx.cwd);
        try {
          logRunInteraction({ sessionId: ctx.sessionId, runId: ctx.runId }, "ee_injection", {
            eventSubtype: "extract",
            durationMs: Math.round(eeResult.durationMs),
            data: {
              ok: eeResult.ok,
              mistakes: eeResult.mistakes ?? null,
              stored: eeResult.stored ?? null,
            },
          });
        } catch {
          // DB errors must not break /ideal
        }
      }
      // B1: clear active-run on successful ship.
      clearWorkspaceFocus();
      return {
        runId: ctx.runId,
        stage: "approved",
        success: true,
        reason: "shipped",
        sprintsRun,
        shipped: true,
      };
    }

    // Build continue-feedback for next iteration. Prefer the detailed focus
    // sprint-runner already built (`iter.nextFocus` — verify detail + cause,
    // S5/S6 must-fix items, residual plan deviations, S3b unfinished tasks;
    // see sprint-runner.ts Step 9) so the next sprint is not blind to WHY the
    // previous one failed. Only fall back to the bare summary string when
    // nextFocus is absent or empty — parity with the phase-orchestrated path
    // (`carryOver: prevSprint?.nextFocus ? { focus: prevSprint.nextFocus } :
    // undefined` in phase-path.ts), which already threads nextFocus correctly.
    carryOver = {
      focus:
        iter.nextFocus && iter.nextFocus.trim().length > 0
          ? iter.nextFocus
          : iter.lastVerifyResult === "PASS"
            ? `improve criteria coverage: met=${iter.criteriaMet}, partial=${iter.criteriaPartial}, unmet=${iter.criteriaUnmet}`
            : `fix verify failures (last result: ${iter.lastVerifyResult})`,
    };

    // The replacement for the removed sprint ceiling: sprints that stop moving the
    // criteria or the score end the loop (sprint-progress.ts).
    const progressVerdict = progress.record({ criteriaMet: iter.criteriaMet ?? 0, scoreAfter: iter.scoreAfter ?? 0 });
    if (progressVerdict.stop) {
      yield {
        type: "content",
        content: `\n> ${progressVerdict.streak} consecutive sprint(s) made no progress on the criteria or score — stopping without satisfying Definition-of-Done.\n`,
      } as StreamChunk;
      clearWorkspaceFocus();
      return {
        runId: ctx.runId,
        stage: "halted",
        success: false,
        reason: "no_progress",
        sprintsRun,
      };
    }
  }

  // Reached only when the user typed `--max-sprints N` and all N sprints ran.
  yield {
    type: "content",
    content: `\n> Reached --max-sprints (${flags.maxSprints}) without satisfying Definition-of-Done.\n`,
  } as StreamChunk;
  // B1: clear active-run when max-sprints reached.
  clearWorkspaceFocus();
  return {
    runId: ctx.runId,
    stage: "halted",
    success: false,
    reason: "max_sprints_reached",
    sprintsRun,
  };
}
