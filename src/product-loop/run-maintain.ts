import { logRunInteraction } from "../council/interaction-sink.js";
import { createRun } from "../flow/run-manager.js";
import { logUIInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index.js";
import { claimActiveRunSlot, writeManifest } from "./artifact-io.js";
import { buildMaintenanceTask } from "./maintenance-task.js";
import type { ProductLoopOptions, ProductLoopResult, RunIdSink } from "./product-loop-options.js";

/**
 * Mode C — single-task maintenance flow.
 *
 * Skeleton wiring per .planning/MAINTAIN-MODE.md. Builds a basic
 * MaintenanceTask from the user's idea (no clarify questions yet — P17
 * follow-up), gathers codebase intel, runs the 5-stage task cycle,
 * builds a PR, optionally invokes `gh pr create`.
 */
export async function* runMaintain(
  opts: ProductLoopOptions,
  runIdSink?: RunIdSink,
): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  const { idea, flowDir, llm, flags, cwd, processMessageFn, detectVerifyRecipe, respondToPreflight, sessionModelId } =
    opts;
  if (!idea?.trim()) {
    yield { type: "content", content: "error: /ideal maintain requires a task description" } as StreamChunk;
    return { runId: "", stage: "error", success: false, reason: "missing_idea" };
  }
  if (!cwd || !processMessageFn || !detectVerifyRecipe) {
    yield {
      type: "content",
      content: "error: Mode C requires cwd, processMessageFn, and detectVerifyRecipe bridges",
    } as StreamChunk;
    return { runId: "", stage: "error", success: false, reason: "missing_bridges" };
  }

  const { gatherCodebaseIntel, runMaintenanceTask, buildPr, ghCreatePr } = await import("../maintain/index.js");
  const { randomUUID } = await import("node:crypto");
  const { promises: fsp } = await import("node:fs");
  const pathMod = await import("node:path");

  const runState = await createRun(flowDir);
  const runId = runState.id;
  // Publish the id immediately so a throw / teardown after this point still
  // produces a `run-finished` that names the run (see RunIdSink).
  if (runIdSink) runIdSink.runId = runId;

  await writeManifest(flowDir, runId, {
    idea,
    maxSprints: 1, // Mode C: one task → one PR by design (a route, not a budget)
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

  yield { type: "content", content: "\n> Mode C: single-task maintenance flow\n" } as StreamChunk;

  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent({
      t: "event",
      kind: "route-decision",
      path: "maintain",
      complexity: opts.complexity ?? "unknown",
      forceCouncil: false,
      runId,
    });
  } catch {
    /* best-effort */
  }
  try {
    logRunInteraction({ sessionId: opts.sessionId, runId }, "routing", {
      eventSubtype: "ideal_maintain",
      data: { mode: "maintain", explicit: opts.mode === "maintain" },
    });
  } catch {
    /* DB errors must not break /ideal */
  }
  logUIInteraction(opts.sessionId, {
    subtype: "route_decision",
    data: { path: "maintain", complexity: opts.complexity ?? "unknown", forceCouncil: false, runId },
  });

  const taskId = randomUUID();
  const nowIso = new Date().toISOString();
  const task = buildMaintenanceTask(idea, taskId, nowIso);

  yield { type: "content", content: "\n> Gathering codebase intel...\n" } as StreamChunk;
  const intel = await gatherCodebaseIntel({ cwd, task });

  // Populate task with intel-derived fields so the runner + PR body have them.
  task.candidateFiles = intel.candidateFiles.map((c) => c.path);
  task.impactRadius = intel.impactRadius;
  task.regressionTestFiles = intel.regressionTests;

  const ctx = {
    runId,
    sessionId: opts.sessionId,
    cwd,
    llm: {
      generate: (modelId: string, system: string, prompt: string, maxTokens?: number) =>
        llm.generate(modelId, system, prompt, maxTokens),
    },
    processMessageFn,
    detectVerifyRecipe,
    respondToPreflight,
  };

  const taskResult = yield* runMaintenanceTask({
    task,
    codebaseIntel: intel,
    ctx,
    leaderModelId: sessionModelId,
    costAware: false, // /ideal: no spend-driven model downshift (user decision: no limits)
  });

  if (taskResult.status !== "done") {
    yield {
      type: "content",
      content: `\n> Mode C halted at status=${taskResult.status}: ${taskResult.failureReason ?? "unknown"}\n`,
    } as StreamChunk;
    return { runId, stage: "halted", success: false, reason: taskResult.failureReason ?? taskResult.status };
  }

  yield { type: "content", content: "\n> Building PR artifact...\n" } as StreamChunk;
  let pr: Awaited<ReturnType<typeof buildPr>>;
  try {
    pr = await buildPr({
      task,
      codebaseIntel: intel,
      result: taskResult,
      cwd,
      leaderModelId: sessionModelId,
      costAware: false, // /ideal: no spend-driven model downshift (user decision: no limits)
      llm: { generate: ctx.llm.generate },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    yield { type: "content", content: `\n> PR build failed: ${msg}\n` } as StreamChunk;
    return { runId, stage: "halted", success: false, reason: `pr_build_failed: ${msg}` };
  }

  // Always persist PR artifact for the user to review.
  const prMdPath = pathMod.join(flowDir, "runs", runId, "pr.md");
  try {
    await fsp.mkdir(pathMod.dirname(prMdPath), { recursive: true });
    const persistBody = `# ${pr.title}\n\nBranch: \`${pr.branch}\`\n\n${pr.body}\n\n---\n\n\`\`\`diff\n${pr.diff}\n\`\`\`\n`;
    await fsp.writeFile(prMdPath, persistBody, "utf8");
  } catch {
    /* non-fatal */
  }

  yield {
    type: "content",
    content: `\n## PR ready: ${pr.title}\nBranch: \`${pr.branch}\`\nFiles changed: ${pr.changedFiles.length}${
      pr.filesOutsideRadius.length > 0 ? ` (${pr.filesOutsideRadius.length} outside declared radius)` : ""
    }\nArtifact: \`${prMdPath}\`\n\n${pr.body}\n`,
  } as StreamChunk;

  if (opts.ghPr) {
    yield { type: "content", content: "\n> Creating PR via gh CLI...\n" } as StreamChunk;
    const ghResult = await ghCreatePr({ branch: pr.branch, title: pr.title, body: pr.body, cwd });
    if (ghResult.ok && ghResult.url) {
      yield { type: "content", content: `\n> PR created: ${ghResult.url}\n` } as StreamChunk;
    } else {
      yield {
        type: "content",
        content: `\n> gh pr create skipped/failed: ${ghResult.reason ?? "unknown"}\n`,
      } as StreamChunk;
    }
  }

  return { runId, stage: "approved", success: true, reason: "pr_ready", sprintsRun: 1, shipped: true };
}
