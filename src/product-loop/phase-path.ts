/**
 * The phase-orchestrated sprint path (Subsystem E, the default driver): hand
 * runPhases a sprint adapter, a leader and the customer-verdict awaiter, forward
 * its chunks (mirroring push notifications to chat), then DERIVE the run verdict
 * from the sprint outcomes the run recorded and persist it.
 *
 * One job: run the phases and turn them into a run result. Returns null when the
 * prerequisites are missing so the caller falls back to sprint-drain.ts.
 */
import { logRunInteraction } from "../council/interaction-sink.js";
import { resolveLeaderModel } from "../council/leader.js";
import { readSprintOutcomes } from "../flow/run-artifacts.js";
import type { StreamChunk } from "../types/index.js";
import { readManifest, writeManifest } from "./artifact-io.js";
import { broadcastPhaseChunk, chatEnvConfig, createCustomerVerdictAwaiter } from "./chat-bridge.js";
import { extractRunToEE } from "./cross-run-memory.js";
import type { DriverContext } from "./loop-driver.js";
import type { ProductLoopResult, RunIdSink } from "./product-loop-options.js";
import { deriveRunVerdict, runIsTerminal } from "./run-verdict.js";
import { runSprintTracked } from "./sprint-tracking.js";
import type { IterationState, ProductSpec, RoleSlot } from "./types.js";

/**
 * The phase path's multi-writer state, one object passed by reference: the
 * sprint adapter runPhases drives writes all three fields; runPhasesPath reads
 * `sprintsRun` for its result.
 */
interface PhaseRunState {
  /** Sprints STARTED on this path (also published to the RunIdSink). */
  sprintsRun: number;
  /** The phase `sprintHistory` belongs to; a new phase resets the history. */
  currentPhaseId: string | null;
  /** Completed sprints of the current phase (CB-2 history, carry-over source). */
  sprintHistory: IterationState[];
}

/**
 * Phase-orchestrated sprint path (Subsystem E).
 *
 * Returns a ProductLoopResult when it ran to completion (pass or abort),
 * or null when prerequisites were unavailable (no projectContext) so the
 * caller can fall through to the legacy drainSprints path.
 *
 * Gated behind MUONROI_PHASE_MODE !== "0" by both callers (runStart / runResume).
 */
export async function* runPhasesPath(args: {
  ctx: DriverContext;
  productSpec: ProductSpec;
  roleAssignments: Map<RoleSlot, { modelId: string; provider: string; tier?: string }>;
  runIdSink?: RunIdSink;
}): AsyncGenerator<StreamChunk, ProductLoopResult | null, unknown> {
  const { ctx, productSpec, roleAssignments, runIdSink } = args;
  // This path returned NO `sprintsRun` on any exit, so every phase-orchestrated
  // run — the default — reported `undefined ?? 0` in `run-finished`.
  const state: PhaseRunState = { sprintsRun: 0, currentPhaseId: null, sprintHistory: [] };

  // Load prerequisites: projectContext and manifest.
  const { readProjectContext } = await import("./discovery-persistence.js");
  const { runPhases } = await import("./phase-runner.js");

  const projectContext = await readProjectContext(ctx.flowDir, ctx.runId);
  const manifest = await readManifest(ctx.flowDir, ctx.runId);

  if (!projectContext || !manifest) {
    // Prerequisites unavailable — signal fall-through to legacy path.
    yield {
      type: "content",
      content: "\n> [phase-mode] projectContext or manifest unavailable — falling back to legacy sprint loop.\n",
    } as StreamChunk;
    return null;
  }

  // Build a ClarifiedSpec from the stored projectContext.
  const { clarifiedSpecFromContext } = await import("./gather.js");
  const clarifiedSpec = clarifiedSpecFromContext(projectContext);

  // Resolve leader model id and build a LeaderLike adapter over ctx.llm.
  const leaderModelId = resolveLeaderModel(ctx.sessionModelId);
  const leader = {
    generate: (leaderArgs: { system: string; prompt: string; maxTokens: number }) =>
      ctx.llm.generate(leaderModelId, leaderArgs.system, leaderArgs.prompt).then((text) => ({
        content: text,
        costUsd: 0,
      })),
  };

  // Build the sprintRunner adapter: runPhases passes { sprintN, phaseId, conversationContext, phaseScope }
  // while runSprint expects the full RunSprintArgs shape.
  // History is accumulated per-phase so circuit-breaker CB-2 (oscillation detection)
  // and carry-over between sprints within a phase work correctly.
  const sprintRunner = createPhaseSprintRunner(state, { ctx, productSpec, roleAssignments, runIdSink });

  // Chat setup (opt-in via env vars; no-op when unset).
  const chatCfg = chatEnvConfig();
  let chatClient: import("../chat/types.js").ChatClient | null = null;
  let slug: string | null = null;
  if (chatCfg) {
    chatClient = chatCfg.client;
    const { productSlug } = await import("./product-identity.js");
    slug = productSlug(manifest.idea);
  }

  const awaitCustomerVerdict = createCustomerVerdictAwaiter({ ctx, chatClient, slug, manifest, leader });

  // No spend gate here. CB-0 (halt when the spend gauge is unreadable) and the
  // `remainingUsd` headroom that phase-plan, review/retro/standup and the verdict
  // resolver used to read all existed to enforce `--max-cost`; `/ideal` has no
  // spend cap (user decision). Spend is still MEASURED per phase (phase-budget.ts)
  // and per sprint (sprint-runner.ts), and an unreadable gauge is still reported.

  const phaseGen = runPhases({
    flowDir: ctx.flowDir,
    runId: ctx.runId,
    manifest,
    clarifiedSpec,
    projectContext,
    leader: leader as any,
    leaderModelId,
    awaitCustomerVerdict,
    sprintRunner,
    projectCwd: ctx.cwd,
    idea: ctx.idea,
  } as any);

  let phaseOutcome: { pass: boolean; reason?: string } = { pass: false };
  while (true) {
    const step = await phaseGen.next();
    if (step.done) {
      phaseOutcome = step.value as { pass: boolean; reason?: string };
      break;
    }
    const chunk = step.value as StreamChunk;
    // Same guard as the original inline block: only push notifications await the bridge, so other
    // chunks reach `yield` without extra microtask hops.
    if (chunk.type === "push_notification" && chatClient && slug) {
      await broadcastPhaseChunk({ chunk, chatClient, slug, manifest });
    }
    yield chunk;
  }

  // The run-level verdict is DERIVED from the sprint outcomes this run actually
  // recorded — never asserted. It was previously a hardcoded
  // `{pass:true, score:1, reason:"phases_complete"}` written whenever the phase
  // orchestrator returned, so a run whose every sprint failed its engineering
  // floor still marked itself passed AND stamped `doneAt`, which made it
  // permanently unresumable (findLatestIncompleteRun skips any manifest with
  // doneAt set).
  const sprintOutcomes = await readSprintOutcomes(ctx.flowDir, ctx.runId).catch((e) => {
    console.error(
      `[product-loop] run verdict: readSprintOutcomes failed for ${ctx.runId}: ${(e as Error)?.message}` +
        " — treating as no outcomes, which cannot pass",
    );
    return [];
  });
  const runVerdict = deriveRunVerdict({
    outcomes: sprintOutcomes,
    phasesPassed: phaseOutcome.pass,
    phaseReason: phaseOutcome.reason,
  });

  // Persist the derived verdict on every path, pass or fail, so `/ideal status`
  // reports the truth. `doneAt` is stamped ONLY for a terminal (passing) run;
  // a failed run stays resumable.
  const finalManifest = await readManifest(ctx.flowDir, ctx.runId);
  if (finalManifest) {
    await writeManifest(ctx.flowDir, ctx.runId, {
      ...finalManifest,
      ...(runIsTerminal(runVerdict) ? { doneAt: new Date() } : {}),
      verdict: runVerdict,
    });
  }

  if (!runVerdict.pass) {
    return {
      runId: ctx.runId,
      stage: "halted",
      success: false,
      reason: runVerdict.reason ?? phaseOutcome.reason ?? "phase-orchestrator-halt",
      sprintsRun: state.sprintsRun,
    };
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
  return {
    runId: ctx.runId,
    stage: "approved",
    success: true,
    reason: runVerdict.reason ?? "phases_complete",
    sprintsRun: state.sprintsRun,
    shipped: true,
  };
}

/**
 * The sprint adapter runPhases drives: runPhases passes `{ sprintN, phaseId,
 * conversationContext, phaseScope }`, runSprintTracked needs the full sprint args.
 * Counts every sprint it starts and keeps the per-phase history in `state`.
 */
function createPhaseSprintRunner(
  state: PhaseRunState,
  args: {
    ctx: DriverContext;
    productSpec: ProductSpec;
    roleAssignments: Map<RoleSlot, { modelId: string; provider: string; tier?: string }>;
    runIdSink?: RunIdSink;
  },
) {
  const { ctx, productSpec, roleAssignments, runIdSink } = args;
  return async function* (sprintCtx: unknown) {
    const sc = sprintCtx as {
      sprintN: number;
      phaseId?: string;
      conversationContext?: string;
      phaseScope?: { criteria: string[]; scope: string };
    };

    // Counted here, at the top of the adapter, because this generator has NO
    // try/catch: an implementation-stage throw (e.g. the isolated-impl deadline)
    // escapes runPhases and runPhasesPath entirely and lands in
    // runProductLoop's `catch`, which never sees a result. That is run
    // mtv9v1xu7615's exact exit.
    state.sprintsRun++;
    if (runIdSink) runIdSink.sprintsRun = state.sprintsRun;

    // Reset history when a new phase begins.
    if ((sc.phaseId ?? null) !== state.currentPhaseId) {
      state.currentPhaseId = sc.phaseId ?? null;
      state.sprintHistory = [];
    }

    // Carry the previous sprint's failure focus (unmet criteria / verify failures
    // / residual plan deviations) into this sprint so each iteration continues the
    // specific risky parts instead of restarting blind — parity with the legacy
    // drainSprints path. Without this the phase-orchestrated loop dropped the
    // feedback-routing focus between sprints.
    const prevSprint = state.sprintHistory[state.sprintHistory.length - 1];
    // S1: runSprintTracked wraps runSprint verbatim (every yielded chunk,
    // including halt, is forwarded unchanged) and registers the sprint in
    // sprint-plan.json + moves tasks.json statuses around it — see
    // sprint-tracking.ts. Shared with the legacy drainSprints call site (sprint-drain.ts).
    const inner = runSprintTracked({
      sprintN: sc.sprintN,
      ctx,
      productSpec,
      roleAssignments,
      history: [...state.sprintHistory],
      phaseScope: sc.phaseScope,
      carryOver: prevSprint?.nextFocus ? { focus: prevSprint.nextFocus } : undefined,
    });

    let result: IterationState | undefined;
    while (true) {
      const n = await inner.next();
      if (n.done) {
        result = n.value;
        break;
      }
      // Site 3 — no try/catch here; without explicit halt handling the generator
      // returns normally and the phase orchestrator treats it as a completed sprint.
      // Forward the halt chunk upstream so runPhases can surface it to the user.
      if (n.value && (n.value as StreamChunk).type === "halt") {
        yield n.value;
        // Return a sentinel IterationState so the phase runner records a halted stage.
        return {
          sprintN: sc.sprintN,
          stage: "halted",
          scoreBefore: 0,
          scoreAfter: 0,
          criteriaMet: 0,
          criteriaPartial: 0,
          criteriaUnmet: 0,
          costUsd: 0,
          lastVerifyResult: (n.value as StreamChunk).haltChunk?.reason ?? "no_recipe",
        } as IterationState;
      }
      yield n.value;
    }

    // Accumulate completed sprint into history for subsequent sprints in this phase.
    if (result && typeof result === "object" && "criteriaMet" in result) {
      state.sprintHistory.push(result);
    }
    return result!;
  };
}
