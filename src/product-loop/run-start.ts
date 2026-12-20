import { logRunInteraction } from "../council/interaction-sink.js";
import { createRun } from "../flow/run-manager.js";
import { setWorkspaceFocus } from "../state/active-run.js";
import { logUIInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index.js";
import { claimActiveRunSlot, writeManifest } from "./artifact-io.js";
import { fireAutoReport } from "./chat-bridge.js";
import { formatCostPreview, previewRunCost } from "./cost-preview.js";
import { announceDriverBail, buildBacklogAndSprintPlan, loadProductSpec } from "./council-handoff.js";
import { type DriverContext, type DriverResult, runLoopDriver } from "./loop-driver.js";
import { runPhasesPath } from "./phase-path.js";
import type { ProductLoopOptions, ProductLoopResult, RunIdSink } from "./product-loop-options.js";
import { resolveRoleAssignments } from "./role-assignments.js";
import { drainSprints } from "./sprint-drain.js";

/** start: createRun → loop-driver (gather/research/scoping) → sprint loop → done|halted. */
export async function* runStart(
  opts: ProductLoopOptions,
  runIdSink?: RunIdSink,
): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  const { idea, flowDir, llm, flags, respondToQuestion, respondToPreflight } = opts;
  if (!idea?.trim()) {
    yield { type: "content", content: "error: /ideal start requires an idea" } as StreamChunk;
    return { runId: "", stage: "error", success: false, reason: "missing_idea" };
  }

  const runState = await createRun(flowDir);
  const runId = runState.id;
  // Publish the id immediately so a throw / teardown after this point still
  // produces a `run-finished` that names the run (see RunIdSink).
  if (runIdSink) runIdSink.runId = runId;

  await writeManifest(flowDir, runId, {
    idea,
    maxSprints: flags.maxSprints,
    doneThreshold: flags.doneThreshold,
    stack: flags.stack,
    createdAt: new Date(),
  });

  // This run has an idea, so it owns the workspace focus. Conditional: it only
  // displaces a holder that has NO usable manifest (the session-boot skeleton
  // from `Orchestrator._initFlow`), never another real run. See
  // `claimActiveRunSlot` for the measured `qa-platform` case this closes.
  await claimActiveRunSlot(flowDir, runId).catch((err) => {
    console.error(`[ideal] could not claim the Active Run pointer for ${runId}: ${(err as Error)?.message}`);
  });

  if (opts.cwd) {
    try {
      const { isFlowNativeEnabled } = await import("../workflow/flags.js");
      if (isFlowNativeEnabled()) {
        const { ensureProductPlanningWorkspace } = await import("../workflow/product-workspace.js");
        ensureProductPlanningWorkspace(opts.cwd, {
          idea,
          sessionModelId: opts.sessionModelId,
          runId,
        });
      }
    } catch (err) {
      console.error(`[ideal] flow product workspace bootstrap failed: ${(err as Error).message}`);
    }
  }

  // Surface a cost ESTIMATE before the loop kicks off — for information only.
  // `/ideal` has no spend cap (user decision), so nothing is compared against one
  // and nothing recommends shrinking the run. Unknown-pricing models say so.
  const preview = previewRunCost({
    sessionModelId: opts.sessionModelId,
    maxSprints: flags.maxSprints,
  });
  yield { type: "content", content: `\n${formatCostPreview(preview)}\n` } as StreamChunk;

  // Emit route-decision harness event (agent-mode only; no-op otherwise).
  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent({
      t: "event",
      kind: "route-decision",
      path: "council",
      complexity: opts.complexity ?? "unknown",
      underspecified: !!opts.needsClarification,
      forceCouncil: !!opts.flags.forceCouncil,
      sufficiencyMissing: opts.sufficiencyMissing ?? [],
      runId,
    });
  } catch {
    /* best-effort */
  }
  logUIInteraction(opts.sessionId, {
    subtype: "route_decision",
    data: {
      path: "council",
      complexity: opts.complexity ?? "unknown",
      forceCouncil: !!opts.flags.forceCouncil,
      sufficiencyMissing: opts.sufficiencyMissing ?? [],
      runId,
    },
  });

  const ctx: DriverContext = {
    runId,
    flowDir,
    idea,
    sessionModelId: opts.sessionModelId,
    llm,
    flags,
    respondToQuestion,
    respondToPreflight,
    cwd: opts.cwd,
    sessionId: opts.sessionId,
    processMessageFn: opts.processMessageFn,
    runIsolatedTask: opts.runIsolatedTask,
    detectVerifyRecipe: opts.detectVerifyRecipe,
    skipPriorContext: opts.skipPriorContext,
    sufficiencyMissing: opts.sufficiencyMissing,
    conversationContext: opts.conversationContext,
    abortSignal: opts.abortSignal,
  };

  // Phase 1: outer FSM (gather → research → scoping → approved | halted).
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
    // Persist the halt/crash so forensics can surface it via `usage forensics`.
    // Circuit-breaker rejections (CB-1 cost-projection in sprint-runner) are
    // the common case — they previously vanished into the TUI scrollback only.
    try {
      const sid = { sessionId: opts.sessionId, runId };
      const isCB = msg.startsWith("Halted by circuit breaker");
      logRunInteraction(sid, "council", {
        eventSubtype: isCB ? "sprint_halt" : "loop_error",
        data: {
          runId,
          stage: "driver",
          reason: msg.slice(0, 2000),
          isCircuitBreaker: isCB,
        },
      });
    } catch {
      /* best-effort */
    }
    yield { type: "error", error: true, content: msg } as any;
    return { runId, stage: "error", success: false, reason: msg };
  }

  if (!driverResult?.success || driverResult.stage !== "approved") {
    yield* announceDriverBail(driverResult, runId);
    return { ...driverResult!, runId };
  }

  // Phase 2: sprint loop until done or halted.
  const productSpec = await loadProductSpec(flowDir, runId, idea, opts.flags.stack);
  const roleAssignments = opts.roleAssignments ?? (await resolveRoleAssignments(opts.sessionModelId));

  // A2: Build Backlog + Sprint Plan before entering the sprint loop.
  // Idempotent — skips if backlog.json / sprint-plan.json already exist (resume safety).
  const { sprintCount, sprintIds } = await buildBacklogAndSprintPlan({
    flowDir,
    runId,
    productSpec,
    ctx,
    sessionModelId: opts.sessionModelId,
    maxSprints: flags.maxSprints,
    onChunk: (chunk) => void chunk, // chunks yielded below via the emit event
  });

  // Yield a brief confirmation chunk so the user sees the committed plan.
  yield {
    type: "content",
    content: `\n> Committed: ${sprintCount} sprint${sprintCount === 1 ? "" : "s"} planned. Sprint 1 active.\n`,
  } as StreamChunk;

  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent({
      t: "event",
      kind: "sprint-plan-committed",
      runId,
      projectDir: opts.cwd ?? null,
      sprintCount,
      sprintIds,
      source: "council",
      ts: Date.now(),
    });
  } catch {
    /* best-effort */
  }

  // B1: update active-run store so StatusBar shows sprint progress.
  // B2: auto-fire "run started" to Discord when configured.
  try {
    const { productSlug: deriveSlug } = await import("./product-identity.js");
    const slug = deriveSlug(idea);
    await setWorkspaceFocus(flowDir, { runId, productSlug: slug, reason: "sprint-plan-committed" });
    fireAutoReport("sprint-plan-committed", { runId, flowDir, productSlug: slug, sprintCount });
  } catch {
    /* best-effort — never break /ideal over status bar or reporter */
  }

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
    history: [],
    flags,
    runIdSink,
  });
}
