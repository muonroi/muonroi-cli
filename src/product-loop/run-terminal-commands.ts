/**
 * The two `/ideal` subcommands that end a run by decree: `abort` (mark the
 * manifest aborted, post the EE phase outcome, still extract what the run
 * learned) and `ship` (force the final user gate on a run whose last verify
 * passed, then stamp it shipped).
 *
 * One job: terminate a run on the user's word.
 */
import { logRunInteraction } from "../council/interaction-sink.js";
import { fireAndForgetPhaseOutcome } from "../ee/phase-outcome.js";
import type { StreamChunk } from "../types/index.js";
import { readIterations, readManifest, writeManifest } from "./artifact-io.js";
import { extractRunToEE } from "./cross-run-memory.js";
import { buildContinueFeedback } from "./feedback-routing.js";
import type { ProductLoopOptions, ProductLoopResult } from "./product-loop-options.js";
import { findLatestIncompleteRun } from "./run-catalog.js";

export async function* runAbort(opts: ProductLoopOptions): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  // A/B — bare `/ideal abort` (no runId, e.g. the recovery card's Abort option):
  // auto-detect the newest incomplete run, mirroring resume.
  let resolvedRunId = opts.runId;
  if (!resolvedRunId) {
    const latest = await findLatestIncompleteRun(opts.flowDir);
    if (!latest) {
      yield { type: "content", content: "No incomplete run to abort.\n" } as StreamChunk;
      return { runId: "", stage: "error", success: false, reason: "no_incomplete_run" };
    }
    resolvedRunId = latest.id;
  }
  const m = await readManifest(opts.flowDir, resolvedRunId);
  if (!m) {
    yield { type: "content", content: `Run not found: ${resolvedRunId}\n` } as StreamChunk;
    return { runId: resolvedRunId, stage: "error", success: false, reason: "not_found" };
  }
  await writeManifest(opts.flowDir, resolvedRunId, { ...m, aborted: true, doneAt: new Date() });
  // Fire-and-forget EE phase-outcome=aborted (extension landed in 13-05).
  try {
    fireAndForgetPhaseOutcome({
      sessionId: resolvedRunId,
      phaseName: "product-loop",
      outcome: "aborted" as any,
    });
  } catch {
    /* non-fatal */
  }
  // P1.3: extract run artifacts to EE even on abort — we still want to learn
  // from partial runs. runAbort does not have a full DriverContext so cwd is
  // not available here; fall back to process.cwd() as the project path.
  // EE client is non-fatal (offline queue absorbs transport failures).
  // P1.6: log telemetry for the extract outcome.
  {
    const eeResult = await extractRunToEE(opts.flowDir, resolvedRunId, opts.cwd ?? process.cwd());
    try {
      logRunInteraction({ sessionId: opts.sessionId, runId: resolvedRunId ?? "abort" }, "ee_injection", {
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
  yield { type: "content", content: `Aborted run ${resolvedRunId}.\n` } as StreamChunk;
  return { runId: resolvedRunId, stage: "halted", success: false, reason: "aborted" };
}

export async function* runShip(opts: ProductLoopOptions): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  if (!opts.runId) {
    yield { type: "content", content: "error: ship requires a runId\n" } as StreamChunk;
    return { runId: "", stage: "error", success: false, reason: "missing_runId" };
  }
  const m = await readManifest(opts.flowDir, opts.runId);
  if (!m) {
    yield { type: "content", content: `Run not found: ${opts.runId}\n` } as StreamChunk;
    return { runId: opts.runId, stage: "error", success: false, reason: "not_found" };
  }
  const iters = await readIterations(opts.flowDir, opts.runId);
  if (iters.length === 0) {
    yield { type: "content", content: `not ready to ship: no iterations recorded\n` } as StreamChunk;
    return { runId: opts.runId, stage: "halted", success: false, reason: "not_ready" };
  }
  const last = iters[iters.length - 1]!;
  if (last.lastVerifyResult !== "PASS") {
    yield {
      type: "content",
      content: `not ready to ship: last verify=${last.lastVerifyResult}\n`,
    } as StreamChunk;
    return { runId: opts.runId, stage: "halted", success: false, reason: "not_ready" };
  }

  // Force final user-approval gate (Cond #5). Reuse runPreflight via the
  // respondToPreflight responder: caller handles approve/reject prompt.
  const approved = await opts.respondToPreflight("ship-final");
  if (!approved) {
    yield { type: "content", content: `Ship rejected by user.\n` } as StreamChunk;
    // Build feedback so caller can pipe back into a continue cycle.
    buildContinueFeedback(
      { pass: false, failedCondition: "user_approval", score: last.scoreAfter, reason: "user_rejected" },
      null,
      [],
    );
    return { runId: opts.runId, stage: "halted", success: false, reason: "user_rejected" };
  }
  await writeManifest(opts.flowDir, opts.runId, {
    ...m,
    doneAt: new Date(),
    verdict: { pass: true, score: last.scoreAfter, failedCondition: undefined as any, reason: "force_shipped" },
  });
  yield { type: "content", content: `Shipped run ${opts.runId}.\n` } as StreamChunk;
  return { runId: opts.runId, stage: "approved", success: true, reason: "shipped", shipped: true };
}
