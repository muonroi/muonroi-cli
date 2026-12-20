/**
 * The hot path: a well-specified or trivial request runs as ONE sprint with no
 * council debate — create the run, announce the route, run sprint 1, write the
 * verdict, polish the delivery, extract the run to EE.
 *
 * One job: idea → one sprint → result. Routing into it lives in route-dispatch.
 */
import * as path from "node:path";
import { logRunInteraction } from "../council/interaction-sink.js";
import { createRun } from "../flow/run-manager.js";
import { setWorkspaceFocus } from "../state/active-run.js";
import { logUIInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index.js";
import { claimActiveRunSlot, readManifest, writeManifest } from "./artifact-io.js";
import { fireAutoReport } from "./chat-bridge.js";
import { extractRunToEE } from "./cross-run-memory.js";
import type { DriverContext } from "./loop-driver.js";
import type { ProductLoopOptions, ProductLoopResult, RunIdSink } from "./product-loop-options.js";
import { resolveRoleAssignments } from "./role-assignments.js";
import { polishDelivery } from "./ship-polish.js";
import { runSprint } from "./sprint-runner.js";
import type { ProductSpec } from "./types.js";

/**
 * P2.5 — Hot-path for complexity=low ideas.
 *
 * Skips Council debate + scoping. Goes straight from idea → single sprint → ship.
 * extractRunToEE still fires so cross-run memory continues to build.
 */
export async function* runHotPath(
  opts: ProductLoopOptions,
  runIdSink?: RunIdSink,
): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  const { idea, flowDir, flags } = opts;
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
    maxSprints: 1, // hot-path: a trivial task is routed to one pass by design (a route, not a budget)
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
      console.error(`[ideal/hot-path] flow product workspace bootstrap failed: ${(err as Error).message}`);
    }
  }

  yield {
    type: "content",
    content: "\n> hot-path: complexity=low → single sprint, no council debate\n",
  } as StreamChunk;

  // Emit route-decision harness event (agent-mode only; no-op otherwise).
  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent({
      t: "event",
      kind: "route-decision",
      path: "hot-path",
      complexity: opts.complexity ?? "low",
      underspecified: !!opts.needsClarification,
      forceCouncil: false,
      runId,
    });
  } catch {
    /* best-effort */
  }

  // Telemetry: log routing decision.
  try {
    logRunInteraction({ sessionId: opts.sessionId, runId }, "routing", {
      eventSubtype: "ideal_hot_path",
      data: { complexity: "low", forceCouncil: false },
    });
  } catch {
    // DB errors must not break /ideal
  }
  logUIInteraction(opts.sessionId, {
    subtype: "route_decision",
    data: { path: "hot-path", complexity: opts.complexity ?? "low", forceCouncil: false, runId },
  });

  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent({
      t: "event",
      kind: "sprint-plan-committed",
      runId,
      projectDir: opts.cwd ?? null,
      sprintCount: 1,
      sprintIds: ["sprint-1"],
      source: "auto",
      ts: Date.now(),
    });
  } catch {
    /* best-effort */
  }

  // B1: update active-run store; B2: auto-fire plan committed.
  try {
    const { productSlug: deriveSlug } = await import("./product-identity.js");
    const slug = deriveSlug(idea);
    await setWorkspaceFocus(flowDir, { runId, productSlug: slug, reason: "sprint-plan-committed" });
    fireAutoReport("sprint-plan-committed", { runId, flowDir, productSlug: slug, sprintCount: 1 });
  } catch {
    /* best-effort */
  }

  // Build a minimal ProductSpec inline (no LLM calls needed for the hot-path).
  const productSpec: ProductSpec = {
    idea,
    persona: "users",
    mvp: [],
    phase2: [],
    architecture: "",
    ioContract: "",
    folderStructure: "",
    sprintEstimate: 1,
    costEstimate: 1,
    stack: flags.stack,
    createdAt: new Date(),
  };

  const ctx: DriverContext = {
    runId,
    flowDir,
    idea,
    sessionModelId: opts.sessionModelId,
    llm: opts.llm,
    flags,
    respondToQuestion: opts.respondToQuestion,
    respondToPreflight: opts.respondToPreflight,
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

  const roleAssignments = opts.roleAssignments ?? (await resolveRoleAssignments(opts.sessionModelId));

  // Run a single sprint (maxSprints=1 enforced regardless of opts.flags.maxSprints).
  let iter: import("./types.js").IterationState;
  try {
    const sprintGen = runSprint({
      sprintN: 1,
      ctx,
      productSpec,
      roleAssignments,
      history: [],
    });
    let result: import("./types.js").IterationState | undefined;
    while (true) {
      const step = await sprintGen.next();
      if (step.done) {
        result = step.value as import("./types.js").IterationState;
        break;
      }
      // Site 1 — forward halt chunk to UI, mark stage halted, stop iteration.
      if (step.value && (step.value as StreamChunk).type === "halt") {
        yield step.value as StreamChunk;
        const manifest = await readManifest(flowDir, runId);
        const haltReason = (step.value as StreamChunk).haltChunk?.reason ?? "no_recipe";
        if (manifest) {
          await writeManifest(flowDir, runId, {
            ...manifest,
            verdict: { pass: false, score: 0, reason: haltReason, failedCondition: undefined as any },
          });
        }
        return { runId, stage: "halted", success: false, reason: haltReason, sprintsRun: 0 };
      }
      yield step.value as StreamChunk;
    }
    iter = result!;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    yield { type: "content", content: `\n> Sprint 1 halted: ${msg}\n` } as StreamChunk;
    const manifest = await readManifest(flowDir, runId);
    if (manifest) {
      await writeManifest(flowDir, runId, {
        ...manifest,
        verdict: { pass: false, score: 0, reason: msg, failedCondition: undefined as any },
      });
    }
    return { runId, stage: "halted", success: false, reason: msg, sprintsRun: 0 };
  }

  if (iter.stage !== "shipped") {
    return {
      runId,
      stage: "halted",
      success: false,
      reason: iter.lastVerifyResult ?? "sprint_not_shipped",
      sprintsRun: 1,
    };
  }

  // Sprint shipped — write final manifest.
  const manifest = await readManifest(flowDir, runId);
  if (manifest) {
    await writeManifest(flowDir, runId, {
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

  // Delivery polish.
  if (opts.cwd) {
    try {
      const polish = await polishDelivery({
        cwd: opts.cwd,
        runDir: path.join(flowDir, "runs", runId),
        productSpec,
        runId,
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

  // P1.3: extract run artifacts to EE for cross-run memory.
  if (opts.cwd) {
    const eeResult = await extractRunToEE(flowDir, runId, opts.cwd);
    try {
      logRunInteraction({ sessionId: opts.sessionId, runId }, "ee_injection", {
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

  return { runId, stage: "approved", success: true, reason: "shipped", sprintsRun: 1, shipped: true };
}
