import { promises as fs } from "node:fs";
import * as path from "node:path";
import { readDebateCheckpoint } from "../council/debate-checkpoint.js";
import { logRunInteraction } from "../council/interaction-sink.js";
import { resolveLeaderModel } from "../council/leader.js";
import type { CouncilLLM, PreflightResponder, QuestionResponder } from "../council/types.js";
import type { EERouteResult } from "../ee/bridge.js";
import { routeModel as eeRouteModel } from "../ee/bridge.js";
import { fireAndForgetPhaseOutcome } from "../ee/phase-outcome.js";
import { readArtifact } from "../flow/artifact-io.js";
import { parseResumeDigest, readSprintOutcomes } from "../flow/run-artifacts.js";
import { createRun, getActiveRunId, loadRun } from "../flow/run-manager.js";
import { getTextModelsForProvider } from "../models/registry.js";
import { loadKeyForProvider } from "../providers/keychain.js";
import type { ProviderId } from "../providers/types.js";
import { ALL_PROVIDER_IDS } from "../providers/types.js";
import { defaultResolveChannelId, maybeAutoFire } from "../reporter/auto-fire.js";
import { clearWorkspaceFocus, setWorkspaceFocus } from "../state/active-run.js";
import { logUIInteraction } from "../storage/index.js";
import type { ModelInfo, StreamChunk, VerifyRecipe } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { isProviderDisabled } from "../utils/settings.js";
import {
  claimActiveRunSlot,
  inspectManifest,
  markIterationCrashed,
  readIterations,
  readManifest,
  writeManifest,
} from "./artifact-io.js";
import { buildBacklog } from "./backlog-builder.js";
import { readBacklog, writeBacklog } from "./backlog-store.js";
import { formatCostPreview, previewRunCost } from "./cost-preview.js";
import { composeRunTranscript, extractRunToEE } from "./cross-run-memory.js";
import { buildContinueFeedback, type ContinueFeedback } from "./feedback-routing.js";
import { type DriverContext, type DriverResult, runLoopDriver } from "./loop-driver.js";
import { resolveRoles } from "./role-registry.js";
import { readRunSpendUsd } from "./run-spend.js";
import { deriveRunVerdict, describeVerdictFailure, runIsTerminal } from "./run-verdict.js";
import { polishDelivery } from "./ship-polish.js";
import { applySprintAssignments, planSprints } from "./sprint-planner.js";
import { createSprintProgressTracker } from "./sprint-progress.js";
import { runSprint } from "./sprint-runner.js";
import { readSprintPlan, setActiveSprint, writeSprintPlan } from "./sprint-store.js";
import { runSprintTracked } from "./sprint-tracking.js";
import type { ImplementationPlanArtifact, IterationState, ProductSpec, RoleSlot } from "./types.js";
import { enforceUndebatedCriteriaGate, undebatedHaltDetail } from "./undebated-criteria-gate.js";

export interface ProductLoopFlags {
  /** @deprecated Ignored — `/ideal` has no spend cap (user decision). Still accepted so callers type-check. */
  maxCost?: number;
  /** Sprint ceiling only when the user typed `--max-sprints N`; absent = none. */
  maxSprints?: number;
  doneThreshold: number;
  stack?: string;
  /** P2.7: when true, always run full council debate even for low-complexity ideas. */
  forceCouncil?: boolean;
  /** @deprecated Ignored — `/ideal` has no token budget (user decision). */
  budgetTokens?: number;
}

export interface ProductLoopOptions {
  /** Required for `start` — the user's idea. Ignored for other subcommands. */
  idea?: string;
  /** Required for resume/abort/ship/status<runId>. */
  runId?: string;
  /** Subcommand selector. Default = start. */
  subcommand?: "start" | "status" | "resume" | "abort" | "ship" | "review";

  flowDir: string;
  /** Session model id from the orchestrator (this.modelId). Used to resolve real council models. */
  sessionModelId: string;
  llm: CouncilLLM;
  flags: ProductLoopFlags;
  respondToQuestion: QuestionResponder;
  respondToPreflight: PreflightResponder;

  /** Optional bridges; sprint-runner uses them when present. */
  cwd?: string;
  processMessageFn?: (message: string) => AsyncGenerator<StreamChunk, void, unknown>;
  /** Isolated bounded task-runner bridge — see DriverContext.runIsolatedTask. */
  runIsolatedTask?: (
    request: import("../types/index.js").TaskRequest,
    opts?: { abortSignal?: AbortSignal; onActivity?: (detail: string) => void },
  ) => Promise<import("../types/index.js").ToolResult>;
  detectVerifyRecipe?: () => Promise<VerifyRecipe | null>;
  /** Test hook: pre-resolved role assignments so the harness can pin model ids. */
  roleAssignments?: Map<RoleSlot, { modelId: string; provider: string; tier?: string }>;
  /** P5: when true, skip cross-run workspace memory injection. */
  skipPriorContext?: boolean;
  /**
   * Feature A — conversation handoff into /ideal. Optional recent-chat summary
   * (from `orchestrator._buildRecentTurnsSummary`) captured when the user ran
   * `/ideal <vague reference>` after discussing a topic. Threaded into the
   * DriverContext so loop-driver can prepend it to its conversationContext.
   * Does NOT overwrite `idea` — the idea stays the user's literal text.
   */
  conversationContext?: string;
  /**
   * Mode C — explicit override. When "maintain", runProductLoop dispatches to
   * runMaintain (single-task PR flow). When "new", forces Mode A (greenfield)
   * even if cwd has a verify recipe. When undefined, auto-detect (verify
   * recipe present + cwd looks like an existing project → Mode C).
   * See .planning/MAINTAIN-MODE.md.
   */
  mode?: "maintain" | "new";
  /** Mode C — opt-in: run `gh pr create` after PR is built. Default false (print to stdout + write to .planning/runs/<runId>/pr.md). */
  ghPr?: boolean;
  /**
   * P2.6: Complexity decision from PIL Layer 1. When "low" and forceCouncil is
   * not set, the dispatcher routes to runHotPath (single sprint, no council debate).
   */
  complexity?: "low" | "medium" | "high";
  /**
   * LLM-decided clarity signal (PIL Layer 1 `needsClarification`). When true the
   * request is UNDERSPECIFIED — the model judged it lacks information it would
   * need to proceed without guessing. It earns the interview/Council path even
   * on an existing repo where a well-specified `standard` task would hot-path.
   * Agent-first replacement for the regex sufficiency scorer: only `quick`
   * (complexity=low) tasks still hot-path when underspecified — a trivial ask is
   * not worth an interview no matter how terse.
   */
  needsClarification?: boolean;
  /**
   * Sufficiency gaps from PIL Layer 1. When non-empty, the dispatcher forces
   * the Council path regardless of complexity — vague prompts MUST go through
   * AskCard discovery before any scaffolding. Each entry seeds a discovery
   * question category (scope/target/intent).
   */
  sufficiencyMissing?: readonly import("../pil/layer1-intent.js").SufficiencyMissing[];
  /**
   * Chat session id (sessions.id) — required for interaction_logs telemetry
   * inserts to satisfy the FK constraint. The /ideal runId is NOT a valid
   * sessions.id; passing runId there silently fails FK on STRICT bun:sqlite.
   */
  sessionId?: string;
  /** S4 — see `DriverContext.abortSignal` (product-loop/types.ts). Forwarded through to every ctx build below. */
  abortSignal?: AbortSignal;
}

export interface ProductLoopResult extends DriverResult {
  /** Number of sprints actually executed (≥ 0). */
  sprintsRun?: number;
  /** Whether the run reached the shipped state (Cond #5 passed). */
  shipped?: boolean;
}

/**
 * Entry point for the Product Ideal Loop.
 *
 * Subcommands:
 *  - start (default): create run → drive FSM → run sprints → done | halted
 *  - status:  list runs (or detail one when runId provided)
 *  - resume:  re-enter the FSM from state.md, marking any in-flight sprint as crashed
 *  - abort:   write manifest aborted=true and post EE phase-outcome=aborted
 *  - ship:    skip Cond #1-#4 if already passing; force final user gate (Cond #5)
 */
export async function* runProductLoop(
  opts: ProductLoopOptions,
): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  const sub = opts.subcommand ?? "start";
  // Filled in by whichever path calls createRun / starts a sprint, so the
  // terminal event can name the run AND its sprint count even on the two exits
  // that never produce a result.
  const runIdSink: RunIdSink = { runId: opts.runId ?? "", sprintsRun: 0 };
  let announced = false;

  try {
    const result = yield* dispatchProductLoop(opts, sub, runIdSink);
    announced = true;
    emitRunFinished({
      runId: result.runId || runIdSink.runId,
      subcommand: sub,
      outcome: outcomeFromResult(result),
      success: !!result.success,
      reason: result.reason ?? "",
      // The sink is the fallback, not 0: runPhasesPath (the DEFAULT driver)
      // returns results that carry no `sprintsRun`, so `?? 0` reported a clean
      // multi-sprint run as zero sprints.
      sprintsRun: result.sprintsRun ?? runIdSink.sprintsRun,
      shipped: !!result.shipped,
    });
    return result;
  } catch (err) {
    announced = true;
    emitRunFinished({
      runId: runIdSink.runId,
      subcommand: sub,
      outcome: "threw",
      success: false,
      reason: (err as Error)?.message ?? "unknown error",
      // Measured on run mtv9v1xu7615: this arm reported `sprintsRun: 0` after
      // three sprints had run (sprint_stage rows at 08:59 / 09:31 / 09:43).
      // Nothing skipped a counter — the arm had none to read, because the
      // exception escaped before a result existed, and it filled the gap with a
      // literal. It now reads the sink the sprint drivers publish to.
      sprintsRun: runIdSink.sprintsRun,
      shipped: false,
    });
    throw err;
  } finally {
    // Reached un-announced ONLY when the consumer stopped pulling — a
    // `gen.return()` from Escape/abort, or a `for await` that broke out. That is
    // failure-class instance 2's exact shape ("the TUI tore the generator down
    // silently"), so it gets a named outcome instead of silence. Nothing is
    // yielded or awaited here: a `yield` inside this `finally` would be
    // swallowed by a consumer that has already stopped iterating.
    if (!announced) {
      emitRunFinished({
        runId: runIdSink.runId,
        subcommand: sub,
        outcome: "abandoned",
        success: false,
        reason: "consumer stopped iterating before the run returned",
        sprintsRun: runIdSink.sprintsRun,
        shipped: false,
      });
    }
  }
}

/**
 * Mutable holder for the run id, so `runProductLoop`'s terminal event can name
 * the run on exits that never produce a `ProductLoopResult` (an exception
 * escaping, or the consumer tearing the generator down). `runId: ""` means the
 * id was genuinely never observed — it is never back-filled with a guess.
 *
 * `sprintsRun` rides here for exactly the same reason: those two exits have no
 * result to read a count from, and both used to report a hardcoded 0. It counts
 * sprints STARTED, which is what the `sprint_stage` rows record — a sprint that
 * died mid-implementation has to appear in its own post-mortem, and run
 * mtv9v1xu7615 is precisely a run whose LAST sprint is the one that failed.
 */
type RunIdSink = { runId: string; sprintsRun: number };

/** How a `/ideal` run ended, as carried by the `run-finished` harness event. */
type RunFinishedOutcome = "approved" | "halted" | "error" | "threw" | "abandoned";

function outcomeFromResult(result: ProductLoopResult): RunFinishedOutcome {
  if (result.stage === "approved") return "approved";
  if (result.stage === "halted") return "halted";
  if (result.stage === "error") return "error";
  // A non-terminal stage escaping as a returned result is a bug elsewhere, but
  // the driver must still be told the run ended. Report it by the success flag
  // rather than inventing a stage it did not report.
  return result.success ? "approved" : "error";
}

/**
 * Emit the `run-finished` terminal event (agent-mode only; a no-op otherwise).
 *
 * `docs/agent-first/SELF-IMPROVEMENT-PLAN.md` §6.0 open item 3: after Phase 0 a
 * FAILING `/ideal` run announces itself (`sprint-halt reason=…`,
 * `announceDriverBail`), but a run that finished FINE emitted nothing at all —
 * so an agent watching the event stream could not tell "approved" from "hung".
 * This is the success counterpart, emitted once per run from the single choke
 * point every subcommand returns through, carrying the outcome so the driver
 * can name it from the event alone. It is not keep-alive chatter: one event, at
 * one boundary, only when a run ends.
 */
function emitRunFinished(payload: {
  runId: string;
  subcommand: string;
  outcome: RunFinishedOutcome;
  success: boolean;
  reason: string;
  sprintsRun: number;
  shipped: boolean;
}): void {
  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent({ t: "event", kind: "run-finished", ...payload, ts: Date.now() });
  } catch (err) {
    // Never let the announcement break the run it is announcing — but never
    // swallow it either (repo No Silent Catch Rule): a lost terminal event is
    // exactly the blindness this emit exists to remove, so it must be greppable.
    console.error(
      `[ideal] run-finished emit failed (outcome=${payload.outcome}, runId=${payload.runId || "<unobserved>"}): ${
        (err as Error)?.message
      }`,
    );
  }
}

async function* dispatchProductLoop(
  opts: ProductLoopOptions,
  sub: NonNullable<ProductLoopOptions["subcommand"]>,
  runIdSink: RunIdSink,
): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  switch (sub) {
    case "status":
      return yield* runStatus(opts);
    case "review":
      return yield* runReview(opts);
    case "resume":
      return yield* runResume(opts, runIdSink);
    case "abort":
      return yield* runAbort(opts);
    case "ship":
      return yield* runShip(opts);
    default: {
      // Mode C dispatch — see .planning/MAINTAIN-MODE.md "Trigger mechanism".
      //   1. Explicit --maintain     → Mode C (strongest signal; wins over --force-council)
      //   2. Explicit --new          → Mode A (skip recipe detection)
      //   3. --force-council         → Mode A (user explicitly wants the full Council/loop)
      //   4. Auto-detect: verify recipe present in cwd → Mode C
      //   5. Otherwise               → Mode A
      if (opts.mode === "maintain") {
        return yield* runMaintain(opts, runIdSink);
      }
      // `--force-council` must bypass the recipe auto-detect. Without this,
      // ANY recipe-bearing repo (package.json/*.csproj/…) routes to runMaintain
      // here — BEFORE the forceCouncil checks below (:189 / :197) are ever
      // reached — so `/ideal --force-council` in an existing project was silently
      // downgraded to maint-edit (observed: route-decision forceCouncil:false,
      // path:maintain). Explicit --maintain above still wins over --force-council.
      //
      // complexity==="high" ALSO bypasses the recipe auto-detect. An
      // architectural change (migration, SDK removal, subsystem rewrite) in a
      // recipe-bearing repo must still earn the full Council — the very intent
      // the complexity gate at :196-207 (and comment :188-195) documents. Before
      // this guard, that gate was dead code for any repo with a verify recipe
      // (real orchestrator ALWAYS wires detectVerifyRecipe), so a high-complexity
      // /ideal was silently downgraded to maint-edit and jumped straight to Edit
      // with no debate (observed: route-decision complexity:high path:maintain).
      if (opts.mode !== "new" && !opts.flags.forceCouncil && opts.complexity !== "high" && opts.detectVerifyRecipe) {
        try {
          const recipe = await opts.detectVerifyRecipe();
          if (recipe) {
            return yield* runMaintain(opts, runIdSink);
          }
        } catch {
          // Detection failure is non-fatal — fall through to Mode A.
        }
      }

      // C1 — Existing-repo bypass. The sufficiency gate below was tuned for
      // greenfield: a vague "todo app" prompt with no folder MUST go to
      // Council so AskCard can pin productType / audience / stack before
      // any scaffolding. But when /ideal runs inside a non-empty folder,
      // those answers are derivable from the source (manifests, dirs, deps)
      // — forcing the user through 6 AskCards is the regression session
      // e2660a052918 demonstrated. Skip the sufficiency gate (and prefer
      // hot-path over full Council for medium complexity) when the cwd is
      // an existing project AND the caller hasn't explicitly forced council.
      //
      // forceCouncil=true still wins — user can opt back into the full
      // Council pipeline when they actually want it (e.g. architectural
      // change to an existing repo).
      const existingRepoBypass = await detectExistingRepoBypass(opts);
      const hasGaps = !!(opts.sufficiencyMissing && opts.sufficiencyMissing.length > 0);
      if (hasGaps && !existingRepoBypass) {
        const forcedOpts: ProductLoopOptions = {
          ...opts,
          flags: { ...opts.flags, forceCouncil: true },
        };
        return yield* runStart(forcedOpts, runIdSink);
      }
      // Existing repo + complexity≠high + well-specified → hot-path. The leader
      // can grep the source instead of interviewing the user. Two things still
      // warrant the full Council/interview path: an architectural change
      // (complexity=high / heavy), OR a request the model flagged as
      // UNDERSPECIFIED (needsClarification) — a standard task missing a target
      // or design decision must be clarified before code. A `quick`
      // (complexity=low) task always hot-paths (handled below) even when
      // underspecified: a trivial ask never earns an interview.
      if (
        existingRepoBypass &&
        opts.complexity !== "high" &&
        !(opts.needsClarification && opts.complexity !== "low") &&
        !opts.flags.forceCouncil
      ) {
        return yield* runHotPath(opts, runIdSink);
      }
      if (opts.complexity === "low" && !opts.flags.forceCouncil) {
        return yield* runHotPath(opts, runIdSink);
      }
      return yield* runStart(opts, runIdSink);
    }
  }
}

/**
 * C1 — Decide whether the existing-repo bypass should fire for THIS run.
 *
 * Returns true when `cwd` contains source code or a manifest (any of:
 * package.json, Cargo.toml, go.mod, pyproject.toml, *.csproj, *.sln,
 * Directory.Build.props, or a top-level source file). False when the
 * folder is empty / probe fails — in which case the original gating
 * (Council for vague greenfield prompts) takes over.
 *
 * Sync probe, no I/O retry. `forceCouncil` overrides this gate at the
 * call site — when the user explicitly asks for Council we honor it
 * even on an existing repo (e.g. "rearchitect this codebase").
 */
async function detectExistingRepoBypass(opts: ProductLoopOptions): Promise<boolean> {
  if (opts.flags?.forceCouncil) return false;
  const cwd = opts.cwd ?? process.cwd();
  try {
    const { detectExistingProject } = await import("./discovery-detection.js");
    const det = await detectExistingProject(cwd);
    return det.classification !== "greenfield";
  } catch {
    // Detection failure is non-fatal — fall back to the original gating.
    return false;
  }
}

/**
 * P2.5 — Hot-path for complexity=low ideas.
 *
 * Skips Council debate + scoping. Goes straight from idea → single sprint → ship.
 * extractRunToEE still fires so cross-run memory continues to build.
 */
async function* runHotPath(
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

/**
 * Heuristic kind detection from the user's idea text. Avoids hardcoding "bug"
 * for everything — keyword-anchored, falls back to "feature" because most
 * "/ideal foo" prompts are additive, not bug fixes.
 */
export function detectMaintenanceKind(idea: string): "bug" | "feature" | "refactor" | "chore" | "docs" {
  const lower = idea.toLowerCase();
  if (/\b(fix|bug|broken|crash|error|fail|regression|hotfix|patch)\b/.test(lower)) return "bug";
  if (/\b(refactor|cleanup|reorganize|rename|split|extract|consolidat)/.test(lower)) return "refactor";
  if (/\b(docs?|documentation|readme|comment|jsdoc|tsdoc)\b/.test(lower)) return "docs";
  if (/\b(chore|cleanup|upgrade|bump|deps?|dependency|dependencies|lint|format)\b/.test(lower)) return "chore";
  return "feature";
}

/**
 * Build default acceptance criteria for Mode C tasks. Lifts heuristics from the
 * idea so the judge has something to evaluate against beyond "verify passes".
 */
export function buildDefaultAcceptanceCriteria(idea: string): string[] {
  const criteria: string[] = ["Existing verify recipe passes after edits"];
  const lower = idea.toLowerCase();
  if (/\b(test|spec|coverage)\b/.test(lower)) {
    criteria.push("New behavior is covered by at least one test");
  }
  if (/\b(no regression|don'?t break|without break|breaking|preserve|backward)/.test(lower)) {
    criteria.push("No regression in existing test suite");
  }
  if (/\b(error|exception|null|undefined|crash)\b/.test(lower)) {
    criteria.push("Error path is handled explicitly (no silent swallowing)");
  }
  return criteria;
}

/**
 * Mode C — single-task maintenance flow.
 *
 * Skeleton wiring per .planning/MAINTAIN-MODE.md. Builds a basic
 * MaintenanceTask from the user's idea (no clarify questions yet — P17
 * follow-up), gathers codebase intel, runs the 5-stage task cycle,
 * builds a PR, optionally invokes `gh pr create`.
 */
async function* runMaintain(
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
  const task = {
    id: taskId,
    kind: detectMaintenanceKind(idea),
    title: idea.split("\n")[0]!.slice(0, 120),
    description: idea,
    acceptance_criteria: buildDefaultAcceptanceCriteria(idea),
    candidateFiles: [] as string[],
    impactRadius: [] as string[],
    regressionTestFiles: [] as string[],
    status: "queued" as const,
    createdAtUtc: nowIso,
    updatedAtUtc: nowIso,
  };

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

/**
 * Announce a non-approved loop-driver outcome before returning it.
 *
 * `runLoopDriver` signals every non-approved terminal state by RETURNING a
 * `DriverResult` — it does not throw — so the `catch` arms at both call sites
 * never see one. Before this helper existed both sites did a bare
 * `return { ...driverResult }`, yielding nothing: the orchestrator's `for await`
 * ended normally, the TUI got no error chunk, no toast and no terminal event,
 * and the run was indistinguishable from a hang.
 *
 * Measured on run `mtmrm9c667d4` (2026-09-04): scoping's `JSON.parse` threw on a
 * synthesis completion truncated at the provider's 4096-token output ceiling,
 * the driver returned `failed_to_synthesize_spec`, and the session emitted zero
 * further chunks, events or LLM calls for 32 minutes while the UI still showed
 * `loop:scoping` active. Every bail reason now routes through here.
 */
function* announceDriverBail(result: DriverResult | undefined, runId: string): Generator<StreamChunk> {
  const detail = result?.detail ?? result?.reason ?? "unknown reason";
  if (!result || result.stage === "error") {
    yield {
      type: "error",
      error: true,
      content: `/ideal run ${runId} stopped before sprints: ${detail}`,
    } as unknown as StreamChunk;
    return;
  }
  yield {
    type: "content",
    content: `\n> /ideal run ${runId} stopped before sprints: ${detail}\n`,
  } as StreamChunk;
}

/** start: createRun → loop-driver (gather/research/scoping) → sprint loop → done|halted. */
async function* runStart(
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

/**
 * A2 — Build Backlog + Sprint Plan after the council debate has produced a ProductSpec.
 *
 * Idempotent: skips if backlog.json / sprint-plan.json already exist on disk
 * (safe for resume flows that re-enter runStart after a crash).
 *
 * Returns the sprintCount + sprintIds that were committed (new or pre-existing),
 * for use in the sprint-plan-committed harness event.
 *
 * Model selection: delegates to backlog-builder.ts + sprint-planner.ts which both
 * use pickCouncilTaskModel — NO hardcoded model ids here.
 */
async function buildBacklogAndSprintPlan(args: {
  flowDir: string;
  runId: string;
  productSpec: ProductSpec;
  ctx: DriverContext;
  sessionModelId: string;
  /** Only sizes the synthetic fallback plan when no real plan could be built — never a ceiling. */
  maxSprints?: number;
  onChunk: (chunk: StreamChunk) => void;
}): Promise<{ sprintCount: number; sprintIds: string[] }> {
  const { flowDir, runId, productSpec, ctx, sessionModelId } = args;
  // Size of the synthetic plan used only when no real plan could be built. One
  // sprint when the user set no ceiling — the loop itself decides how many run.
  const maxSprints = typeof args.maxSprints === "number" && args.maxSprints >= 1 ? args.maxSprints : 1;

  // ── Check idempotency ──────────────────────────────────────────────────────
  const existingBacklog = await readBacklog(flowDir, runId).catch(() => null);
  const existingPlan = await readSprintPlan(flowDir, runId).catch(() => null);

  if (existingBacklog && existingPlan) {
    // Already built — return existing sprint ids for the harness event.
    const ids = existingPlan.sprints.map((s) => s.id);
    return { sprintCount: ids.length, sprintIds: ids };
  }

  // ── Derive ImplementationPlanArtifact from ProductSpec ────────────────────
  // ProductSpec.mvp is a string[] of feature titles. Map each to a mvp_definition
  // entry. This avoids an extra LLM call — the council debate has already produced
  // the plan text; we just need to structure it for the backlog builder.
  const implementationPlan: ImplementationPlanArtifact = {
    mvp_definition: productSpec.mvp.map((feature) => ({
      feature,
      included_in_v1: "yes" as const,
    })),
    acceptance_criteria: [], // council debate artifacts are in delegations.md; keep empty here
    entities: [],
    endpoints: [],
  };

  const leaderModelId = resolveLeaderModel(sessionModelId);

  // ── Build Backlog ──────────────────────────────────────────────────────────
  let backlog = existingBacklog;
  if (!backlog) {
    try {
      // Build ClarifiedSpec from persisted project context (written by loop-driver).
      const { readProjectContext } = await import("./discovery-persistence.js");
      const { clarifiedSpecFromContext } = await import("./gather.js");
      const projectContext = await readProjectContext(flowDir, runId);
      const clarifiedSpec = projectContext
        ? clarifiedSpecFromContext(projectContext)
        : {
            problemStatement: productSpec.idea,
            constraints: [],
            successCriteria: productSpec.mvp,
            scope: productSpec.idea,
            rawQA: [],
            resolved: {} as Record<string, "answered" | "unspecified" | "skipped">,
          };

      backlog = await buildBacklog({
        runId,
        productSlug: productSpec.idea.slice(0, 40).replace(/\s+/g, "-").toLowerCase(),
        spec: clarifiedSpec,
        implementationPlan,
        llm: ctx.llm,
        leaderModelId,
        costAware: false, // /ideal: no spend-driven model downshift (user decision: no limits)
      });
      await writeBacklog(flowDir, runId, backlog);
    } catch (err) {
      // Non-fatal: sprint-runner has a backlog fallback (backlogAnchor="" when null).
      const msg = err instanceof Error ? err.message : String(err);
      args.onChunk({ type: "content", content: `\n> [backlog] Build skipped: ${msg}\n` } as StreamChunk);
      // Return a synthetic single-sprint plan so the harness event fires correctly.
      const sprintIds = Array.from({ length: maxSprints }, (_, i) => `sprint-${i + 1}`);
      return { sprintCount: maxSprints, sprintIds };
    }
  }

  // ── Plan Sprints ───────────────────────────────────────────────────────────
  let plan = existingPlan;
  if (!plan) {
    try {
      plan = await planSprints({
        runId,
        backlog,
        llm: ctx.llm,
        leaderModelId,
        costAware: false, // /ideal: no spend-driven model downshift (user decision: no limits)
        targetEffortPerSprint: 8,
      });
      await writeSprintPlan(flowDir, runId, plan);
      // Update each BacklogItem with status="in_sprint" + assigned_sprint.
      await applySprintAssignments(flowDir, runId, plan);
    } catch (err) {
      // Non-fatal: build a synthetic plan from maxSprints.
      const msg = err instanceof Error ? err.message : String(err);
      args.onChunk({ type: "content", content: `\n> [sprint-plan] Build skipped: ${msg}\n` } as StreamChunk);
      const sprintIds = Array.from({ length: maxSprints }, (_, i) => `sprint-${i + 1}`);
      return { sprintCount: maxSprints, sprintIds };
    }
  }

  // ── Set Sprint 1 Active ────────────────────────────────────────────────────
  if (plan.sprints.length > 0 && !plan.activeSprintId) {
    try {
      const firstSprintId = plan.sprints[0]!.id;
      await setActiveSprint(flowDir, runId, firstSprintId);
    } catch {
      /* non-fatal */
    }
  }

  const ids = plan.sprints.map((s) => s.id);
  return {
    sprintCount: ids.length || maxSprints,
    sprintIds: ids.length > 0 ? ids : Array.from({ length: maxSprints }, (_, i) => `sprint-${i + 1}`),
  };
}

/** Drive sprint-runner repeatedly, honoring max-sprints and continue-feedback routing. */
async function* drainSprints(args: {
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
    // undefined` above), which already threads nextFocus correctly.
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

function chatEnvConfig(): { client: import("../chat/types.js").ChatClient } | null {
  // Lazy load to avoid circular imports. The CJS `require` is unavailable in
  // some ESM hosts, and a resolution failure here used to propagate out of
  // runPhasesPath and abort the whole run — chat broadcasting is optional, so a
  // missing chat provider must degrade to "no chat", never kill the loop.
  try {
    const { readChatProvider } = require("../chat/factory.js") as typeof import("../chat/factory.js");
    const client = readChatProvider();
    return client ? { client } : null;
  } catch (err) {
    console.error(
      `[product-loop] chatEnvConfig: chat provider unavailable, continuing without chat: ${(err as Error)?.message}`,
    );
    return null;
  }
}

/**
 * Best-effort auto-fire helper (B2).
 * Fires-and-forgets a reporter event; never throws.
 * Only does I/O when a Discord client is configured AND reporter.autoFire=true.
 */
function fireAutoReport(
  kind: import("../reporter/auto-fire.js").AutoFireEvent["kind"],
  opts: {
    runId: string;
    flowDir: string;
    productSlug: string;
    sprintN?: number;
    pct?: number;
    verdict?: "pass" | "fail";
    haltReason?: string;
    sprintCount?: number;
  },
): void {
  const chatCfg = chatEnvConfig();
  if (!chatCfg) return;
  void maybeAutoFire(
    {
      kind,
      runId: opts.runId,
      flowDir: opts.flowDir,
      productSlug: opts.productSlug,
      sprintN: opts.sprintN,
      pct: opts.pct,
      verdict: opts.verdict,
      haltReason: opts.haltReason,
      sprintCount: opts.sprintCount,
    },
    {
      chat: chatCfg.client,
      resolveChannelId: defaultResolveChannelId,
    },
  );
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
async function* runPhasesPath(args: {
  ctx: DriverContext;
  productSpec: ProductSpec;
  roleAssignments: Map<RoleSlot, { modelId: string; provider: string; tier?: string }>;
  runIdSink?: RunIdSink;
}): AsyncGenerator<StreamChunk, ProductLoopResult | null, unknown> {
  const { ctx, productSpec, roleAssignments, runIdSink } = args;
  // This path returned NO `sprintsRun` on any exit, so every phase-orchestrated
  // run — the default — reported `undefined ?? 0` in `run-finished`.
  let sprintsRun = 0;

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
  let currentPhaseId: string | null = null;
  let sprintHistory: IterationState[] = [];

  const sprintRunner = async function* (sprintCtx: unknown) {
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
    sprintsRun++;
    if (runIdSink) runIdSink.sprintsRun = sprintsRun;

    // Reset history when a new phase begins.
    if ((sc.phaseId ?? null) !== currentPhaseId) {
      currentPhaseId = sc.phaseId ?? null;
      sprintHistory = [];
    }

    // Carry the previous sprint's failure focus (unmet criteria / verify failures
    // / residual plan deviations) into this sprint so each iteration continues the
    // specific risky parts instead of restarting blind — parity with the legacy
    // drainSprints path. Without this the phase-orchestrated loop dropped the
    // feedback-routing focus between sprints.
    const prevSprint = sprintHistory[sprintHistory.length - 1];
    // S1: runSprintTracked wraps runSprint verbatim (every yielded chunk,
    // including halt, is forwarded unchanged) and registers the sprint in
    // sprint-plan.json + moves tasks.json statuses around it — see
    // sprint-tracking.ts. Shared with the legacy drainSprints call site above.
    const inner = runSprintTracked({
      sprintN: sc.sprintN,
      ctx,
      productSpec,
      roleAssignments,
      history: [...sprintHistory],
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
          lastVerifyResult: (n.value as any).reason ?? "no_recipe",
        } as IterationState;
      }
      yield n.value;
    }

    // Accumulate completed sprint into history for subsequent sprints in this phase.
    if (result && typeof result === "object" && "criteriaMet" in result) {
      sprintHistory.push(result);
    }
    return result!;
  };

  // Chat setup (opt-in via env vars; no-op when unset).
  const chatCfg = chatEnvConfig();
  let chatClient: import("../chat/types.js").ChatClient | null = null;
  let slug: string | null = null;
  if (chatCfg) {
    chatClient = chatCfg.client;
    const { productSlug } = await import("./product-identity.js");
    slug = productSlug(manifest.idea);
  }

  // Terminal fallback: use respondToQuestion (the existing user-prompt API).
  // QuestionResponder takes a questionId string; the UI layer resolves the prompt text.
  const terminalFallback = async (): Promise<{ verdict: "accept" | "reject" | "abort"; feedback?: string }> => {
    const ans = await ctx.respondToQuestion("customer-review-verdict");
    const lower = (ans ?? "").trim().toLowerCase();
    if (lower.startsWith("x")) return { verdict: "abort" as const };
    if (lower.startsWith("r")) {
      const fb = await ctx.respondToQuestion("customer-review-feedback");
      return { verdict: "reject" as const, feedback: fb ?? "" };
    }
    return { verdict: "accept" as const };
  };

  const awaitCustomerVerdict = async (verdictArgs: {
    flowDir: string;
    runId: string;
    phaseId: string;
    sprintN: number;
    reviewSummary: string;
  }): Promise<{ verdict: "accept" | "reject" | "abort"; feedback?: string }> => {
    if (!chatClient || !slug) return terminalFallback();
    const { ensureChannel } = await import("../chat/channel-manager.js");
    const { discordAwaitVerdict } = await import("../chat/verdict-resolver.js");
    const ch = await ensureChannel({
      client: chatClient,
      guildId: process.env.MUONROI_DISCORD_GUILD_ID ?? "unknown",
      slug,
      displayName: manifest.idea,
    });
    if (!ch) return terminalFallback();
    return discordAwaitVerdict({
      flowDir: verdictArgs.flowDir,
      runId: verdictArgs.runId,
      phaseId: verdictArgs.phaseId,
      sprintN: verdictArgs.sprintN,
      productSlug: slug,
      channelId: ch.channelId,
      client: chatClient,
      leader,
      reviewSummary: verdictArgs.reviewSummary,
      fallback: terminalFallback,
    });
  };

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
    if (chunk.type === "push_notification" && chatClient && slug) {
      try {
        const { ensureChannel } = await import("../chat/channel-manager.js");
        const { publish } = await import("../chat/broadcast-bus.js");
        const ch = await ensureChannel({
          client: chatClient,
          guildId: process.env.MUONROI_DISCORD_GUILD_ID ?? "unknown",
          slug,
          displayName: manifest.idea,
        });
        if (ch) {
          await publish({
            client: chatClient,
            channelId: ch.channelId,
            type: "phase-event",
            content: chunk.content ?? "",
          });
        }
      } catch (e) {
        console.warn("muonroi: chat broadcast failed", e);
      }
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
      sprintsRun,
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
    sprintsRun,
    shipped: true,
  };
}

async function loadProductSpec(flowDir: string, runId: string, idea: string, stack?: string): Promise<ProductSpec> {
  const runDir = path.join(flowDir, "runs", runId);
  const roadmap = await readArtifact(runDir, "roadmap.md");
  const raw = roadmap?.sections.get("Product Specification") ?? "";
  const match = raw.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]) as Partial<ProductSpec>;
      return {
        idea: parsed.idea ?? idea,
        persona: parsed.persona ?? "users",
        mvp: parsed.mvp ?? [],
        phase2: parsed.phase2 ?? [],
        architecture: parsed.architecture ?? "",
        ioContract: parsed.ioContract ?? "",
        folderStructure: parsed.folderStructure ?? "",
        sprintEstimate: parsed.sprintEstimate ?? 1,
        costEstimate: parsed.costEstimate ?? 1,
        stack: parsed.stack ?? stack,
        createdAt: parsed.createdAt ? new Date(parsed.createdAt) : new Date(),
      };
    } catch {
      /* fall through */
    }
  }
  return {
    idea,
    persona: "users",
    mvp: [],
    phase2: [],
    architecture: "",
    ioContract: "",
    folderStructure: "",
    sprintEstimate: 1,
    costEstimate: 1,
    stack,
    createdAt: new Date(),
  };
}

// ── Subcommands: status / resume / abort / ship ─────────────────────────────

async function* runStatus(opts: ProductLoopOptions): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  const runsRoot = path.join(opts.flowDir, "runs");
  let entries: string[] = [];
  try {
    // Directories only. `readdir` also returns stray files (`.DS_Store`,
    // `Thumbs.db`), and each one used to inflate the "Active runs (N)" count
    // with something that can never have a row.
    entries = (await fs.readdir(runsRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      console.error(`[product-loop] status: cannot list ${runsRoot}: ${(err as Error)?.message}`);
      yield { type: "content", content: `Cannot read ${runsRoot}: ${(err as Error)?.message}\n` } as StreamChunk;
      return { runId: "", stage: "error", success: false, reason: "runs_dir_unreadable" };
    }
    yield { type: "content", content: "No runs found.\n" } as StreamChunk;
    return { runId: "", stage: "approved", success: true };
  }

  if (opts.runId) {
    const inspection = await inspectManifest(opts.flowDir, opts.runId);
    const m = inspection.manifest;
    if (!m) {
      // "Run not found" was said for a run that plainly exists on disk. Name
      // what was actually wrong, and what can be done instead.
      const exists = entries.includes(opts.runId);
      const head = exists
        ? `Run ${opts.runId} cannot be read: ${inspection.defect?.detail ?? "manifest unusable"}`
        : `Run not found: ${opts.runId}`;
      const lines = [head];
      if (exists && inspection.createdAt) lines.push(`  Created: ${inspection.createdAt.toISOString()}`);
      lines.push(await describeResumableAlternatives(opts.flowDir, opts.runId));
      yield { type: "content", content: `${lines.join("\n")}\n` } as StreamChunk;
      return { runId: opts.runId, stage: "error", success: false, reason: exists ? "manifest_missing" : "not_found" };
    }
    const iters = await readIterations(opts.flowDir, opts.runId);
    const digest = await readResumeDigest(opts.flowDir, opts.runId);
    const outcomes = await readSprintOutcomes(opts.flowDir, opts.runId).catch(() => []);
    const lines = [
      `Run ${opts.runId}: ${m.idea}`,
      `MaxSprints: ${m.maxSprints ?? "none"}  DoneThreshold: ${m.doneThreshold}`,
      `Iterations: ${iters.length}  Aborted: ${m.aborted ?? false}  DoneAt: ${m.doneAt?.toISOString() ?? "—"}`,
    ];
    if (digest) {
      lines.push(
        "",
        "Resume Digest:",
        `  Stage: ${digest.stage}` +
          (typeof digest.sprintN === "number" ? `  Sprint: ${digest.sprintN}` : "") +
          (typeof digest.score === "number" ? `  Score: ${digest.score.toFixed(2)}` : "") +
          (digest.verify ? `  Verify: ${digest.verify}` : ""),
        `  Next: ${digest.nextAction || "—"}`,
      );
    }
    if (outcomes.length > 0) {
      lines.push("", "Sprints:");
      for (const o of outcomes) {
        lines.push(
          `  #${o.sprintN}  ${o.pass ? "✓ pass" : "✗ fail"}  score=${o.score.toFixed(2)}  verify=${o.verify}` +
            // F9 - name the cause, not just the condition. `engineering_floor`
            // alone leaves four possible causes and identifies none of them.
            (describeVerdictFailure(o) ? `  (${describeVerdictFailure(o)})` : ""),
        );
      }
    }
    // Measured spend per phase (no cap to show it against — `/ideal` has none).
    // This replaces the old "Cap: $N" line; the measurement is what stays.
    const { renderPhaseSpendSummary } = await import("./phase-budget.js");
    lines.push("", "Phase spend:", await renderPhaseSpendSummary(opts.flowDir, opts.runId));
    yield { type: "content", content: `${lines.join("\n")}\n` } as StreamChunk;
    return { runId: opts.runId, stage: "approved", success: true };
  }

  // The header used to count `entries` while the loop `continue`d past any run
  // whose manifest would not parse — so the number promised rows that never
  // appeared, and the run it dropped was BY DEFINITION the one with a problem
  // (observed: "Active runs (2):" above a single row, the missing one being the
  // run the user had just asked about). The count is now DERIVED from the rows,
  // so the two cannot disagree again, and an unreadable run gets a row that says
  // what is known about it and why the rest is not.
  const rows: string[] = [];
  for (const id of entries) {
    const inspection = await inspectManifest(opts.flowDir, id);
    const iters = await readIterations(opts.flowDir, id).catch((err) => {
      console.error(`[product-loop] status: iterations.md unreadable for run ${id}: ${(err as Error)?.message}`);
      return [];
    });
    const digest = await readResumeDigest(opts.flowDir, id).catch((err) => {
      console.error(`[product-loop] status: resume digest unreadable for run ${id}: ${(err as Error)?.message}`);
      return null;
    });
    const stagePart = digest ? `  stage=${digest.stage}` : "";

    if (!inspection.manifest) {
      const created = inspection.createdAt ? `  created=${inspection.createdAt.toISOString()}` : "";
      rows.push(
        `  ${id}  <unreadable: ${inspection.defect?.detail ?? "manifest unusable"}>` +
          `  sprints=${iters.length}${stagePart}${created}`,
      );
      continue;
    }
    const m = inspection.manifest;
    rows.push(`  ${id}  ${m.idea.slice(0, 60)}  sprints=${iters.length}${stagePart}  aborted=${m.aborted ?? false}`);
  }

  const lines: string[] = [`Active runs (${rows.length}):`, ...rows];

  // The project's `## Active Run` can name a run none of the rows above can be
  // used for (see `claimActiveRunSlot`). Saying so here is the difference
  // between a visible zombie and an invisible one.
  const activeHolder = await getActiveRunId(opts.flowDir).catch((err) => {
    console.error(`[product-loop] status: cannot read Active Run pointer: ${(err as Error)?.message}`);
    return null;
  });
  if (activeHolder) {
    const held = await inspectManifest(opts.flowDir, activeHolder);
    if (!held.manifest) {
      lines.push(
        "",
        `Note: this project's Active Run is ${activeHolder}, which cannot be used ` +
          `(${held.defect?.detail ?? "manifest unusable"}).`,
        `  The next /ideal run takes the pointer over; ${activeHolder} is left on disk untouched.`,
      );
    }
  }

  yield { type: "content", content: `${lines.join("\n")}\n` } as StreamChunk;
  return { runId: "", stage: "approved", success: true };
}

/** Does `runs/<runId>/` exist? Distinguishes "wrong id" from "broken run". */
async function runDirExists(flowDir: string, runId: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(flowDir, "runs", runId))).isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.error(`[product-loop] runDirExists(${runId}) failed: ${(err as Error)?.message}`);
    }
    return false;
  }
}

/**
 * Name which runs the caller CAN resume, for a failure path that has already
 * enumerated the flow directory and therefore already knows.
 *
 * It never picks a run for the user and never redirects: the ids are printed as
 * ready-to-retype commands. `excludeRunId` drops the run that just failed, so
 * the answer is never "try the thing that did not work".
 */
async function describeResumableAlternatives(flowDir: string, excludeRunId?: string): Promise<string> {
  const candidates = (await listIncompleteRuns(flowDir)).filter((c) => c.id !== excludeRunId);
  if (candidates.length === 0) return 'No resumable run in this project — start one with /ideal "<idea>".';
  const shown = candidates
    .slice(0, 5)
    .map((c) => `  /ideal resume ${c.id}   ${c.idea.slice(0, 60)}`)
    .join("\n");
  const more = candidates.length > 5 ? `\n  …and ${candidates.length - 5} more (/ideal status)` : "";
  return `Resumable ${candidates.length === 1 ? "run" : `runs (${candidates.length})`}:\n${shown}${more}`;
}

/**
 * Read + parse the structured Resume Digest from a run's top-level state.md.
 * Returns null when the run has no digest yet (or only a legacy one-liner).
 */
async function readResumeDigest(flowDir: string, runId: string) {
  const run = await loadRun(flowDir, runId).catch(() => null);
  if (!run) return null;
  return parseResumeDigest(run.state.sections.get("Resume Digest"));
}

/**
 * `/ideal review [runId]` — render a run's composed transcript plus a scored
 * sprint table. Read-only. With no runId, reviews the most recent run (any
 * status — review is a post-hoc lens, not restricted to incomplete runs).
 */
async function* runReview(opts: ProductLoopOptions): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  let resolvedRunId = opts.runId;
  if (!resolvedRunId) {
    const runsRoot = path.join(opts.flowDir, "runs");
    let entries: string[] = [];
    try {
      entries = (await fs.readdir(runsRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error(`[product-loop] review: cannot list ${runsRoot}: ${(err as Error)?.message}`);
      }
      yield { type: "content", content: "No runs to review.\n" } as StreamChunk;
      return { runId: "", stage: "error", success: false, reason: "no_runs" };
    }
    const dated: Array<{ id: string; createdAt: number }> = [];
    const skipped: string[] = [];
    for (const id of entries) {
      const inspection = await inspectManifest(opts.flowDir, id);
      if (!inspection.manifest) {
        skipped.push(`  ${id} — ${inspection.defect?.detail ?? "manifest unusable"}`);
        continue;
      }
      const m = inspection.manifest;
      const createdAt = m.createdAt instanceof Date && !Number.isNaN(m.createdAt.getTime()) ? m.createdAt.getTime() : 0;
      dated.push({ id, createdAt });
    }
    if (dated.length === 0) {
      // "No runs to review" said over N run directories is the same lie
      // `/ideal status` was telling: it hid exactly the runs with a problem.
      const lines =
        skipped.length === 0
          ? ["No runs to review."]
          : [
              `No reviewable run — ${skipped.length} run director${skipped.length === 1 ? "y" : "ies"} exist but cannot be read:`,
              ...skipped,
            ];
      yield { type: "content", content: `${lines.join("\n")}\n` } as StreamChunk;
      return { runId: "", stage: "error", success: false, reason: "no_runs" };
    }
    dated.sort((a, b) => b.createdAt - a.createdAt);
    resolvedRunId = dated[0]!.id;
  }

  const reviewInspection = await inspectManifest(opts.flowDir, resolvedRunId);
  const manifest = reviewInspection.manifest;
  if (!manifest) {
    const detail = reviewInspection.defect;
    const head =
      detail?.code === "missing_file" && !(await runDirExists(opts.flowDir, resolvedRunId))
        ? `Run not found: ${resolvedRunId}`
        : `Run ${resolvedRunId} cannot be reviewed: ${detail?.detail ?? "manifest unusable"}`;
    yield { type: "content", content: `${head}\n` } as StreamChunk;
    return { runId: resolvedRunId, stage: "error", success: false, reason: "not_found" };
  }

  const header = [
    `# Review — run ${resolvedRunId}`,
    "",
    `Idea: ${manifest.idea}`,
    `Aborted: ${manifest.aborted ?? false}  DoneAt: ${manifest.doneAt?.toISOString() ?? "—"}`,
  ];
  const digest = await readResumeDigest(opts.flowDir, resolvedRunId);
  if (digest) {
    header.push(`Last stage: ${digest.stage} — ${digest.nextAction || "—"}`);
  }

  const outcomes = await readSprintOutcomes(opts.flowDir, resolvedRunId).catch(() => []);
  if (outcomes.length > 0) {
    header.push(
      "",
      "## Sprint scores",
      "",
      "| Sprint | Result | Score | Verify | Failed condition | Reason |",
      "|---|---|---|---|---|---|",
    );
    for (const o of outcomes) {
      header.push(
        `| ${o.sprintN} | ${o.pass ? "pass" : "fail"} | ${o.score.toFixed(2)} | ${o.verify} | ${o.failedCondition ?? "—"} | ${o.reason ?? "—"} |`,
      );
    }
  }

  yield { type: "content", content: `${header.join("\n")}\n` } as StreamChunk;

  // The composed transcript (manifest/roadmap/delegations/gray-areas) rounds out
  // the review with the actual debate + spec text. Bounded to 32KB by the composer.
  const transcript = await composeRunTranscript(opts.flowDir, resolvedRunId).catch(() => "");
  if (transcript.trim()) {
    yield { type: "content", content: `\n## Transcript\n${transcript}\n` } as StreamChunk;
  }

  return { runId: resolvedRunId, stage: "approved", success: true };
}

async function* runAbort(opts: ProductLoopOptions): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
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

/**
 * Every resumable run, newest first.
 *
 * "Resumable" = a run with a USABLE manifest (one carrying an `Idea:`; a run
 * that crashed before its idea was written cannot be replayed) AND neither
 * aborted nor terminal (`doneAt` is set on done-gate pass / ship / abort).
 * Sorted by manifest `createdAt` descending, so a bare `/ideal resume` continues
 * the most recent incomplete run without the user having to remember the runId.
 *
 * This returns the whole list rather than just the newest because the failure
 * paths in `runResume` / `runStatus` need to NAME the alternatives, not merely
 * pick one — see `describeResumableAlternatives`.
 */
async function listIncompleteRuns(flowDir: string): Promise<Array<{ id: string; idea: string }>> {
  const runsRoot = path.join(flowDir, "runs");
  let entries: string[];
  try {
    entries = (await fs.readdir(runsRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    // No runs directory yet → nothing to resume. Not an error worth surfacing.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.error(`[product-loop] listIncompleteRuns: readdir failed: ${(err as Error)?.message}`);
    }
    return [];
  }
  const candidates: Array<{ id: string; idea: string; createdAt: number }> = [];
  for (const id of entries) {
    const m = await readManifest(flowDir, id).catch((e) => {
      console.error(`[product-loop] listIncompleteRuns: manifest read failed for ${id}: ${e?.message}`);
      return null;
    });
    if (!m) continue; // no usable manifest → not resumable
    if (m.aborted) continue; // hard-killed
    if (m.doneAt) continue; // terminal (done / shipped)
    const createdAt = m.createdAt instanceof Date && !Number.isNaN(m.createdAt.getTime()) ? m.createdAt.getTime() : 0;
    candidates.push({ id, idea: m.idea, createdAt });
  }
  candidates.sort((a, b) => b.createdAt - a.createdAt);
  return candidates.map(({ id, idea }) => ({ id, idea }));
}

/** The newest resumable run, or null. See `listIncompleteRuns` for the rule. */
async function findLatestIncompleteRun(flowDir: string): Promise<{ id: string; idea: string } | null> {
  return (await listIncompleteRuns(flowDir))[0] ?? null;
}

async function* runResume(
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
  // `runHotPath` (:444) and `runMaintain` (:761) already claimed the pointer;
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

/**
 * Build the inventory of models reachable in this session (= every provider
 * that has a key on the keychain) and let role-registry assign one model per
 * RoleSlot. The resulting Map is consumed by sprint-runner → done-gate Cond #4
 * (PO ↔ Customer cross-model debate). Without this, the Map is empty and the
 * gate immediately returns "missing_roles".
 *
 * On refusal (no keys, single-provider with too few models, or PO/Customer
 * collision) we return an empty Map; done-gate's R5 short-circuit (skip Cond
 * #4 when score < 0.85) keeps early sprints unblocked, and the user-approval
 * gate (Cond #5) still runs so the loop can ship via /ship.
 */
export async function resolveRoleAssignments(
  sessionModelId: string,
): Promise<Map<RoleSlot, { modelId: string; provider: string; tier?: string }>> {
  const out = new Map<RoleSlot, { modelId: string; provider: string; tier?: string }>();
  // Role-assignment inventory scan: intentionally excludes xai for legacy
  // resolveRoles ranking. Derived from ALL_PROVIDER_IDS so future additions
  // are picked up automatically.
  const order: readonly ProviderId[] = ALL_PROVIDER_IDS.filter((p) => p !== "xai");
  const inventory: ModelInfo[] = [];
  for (const p of order) {
    // Honour the user's disabled-provider list. This scan was the ONLY model
    // selector in the codebase that read key presence without also consulting
    // `isProviderDisabled` (compare council/leader.ts resolveParticipants:322/337/343
    // and buildCouncilCandidatePool:388), so a stale key for a provider the user
    // had switched OFF still won a role slot. Downstream that is fatal, not
    // cosmetic: sprint-runner passes `roleAssignments.get("Architect").modelId`
    // into `runCouncil` as its session model, and `resolveParticipants` returns
    // `[]` for a DISABLED provider — so sprint 1 Planning bailed with "No
    // reachable provider" on every run. Measured 2026-09-04: with
    // disabledProviders ["xai","zai","opencode-go","deepseek"] and a stale
    // opencode-go key present, Architect resolved to `opencode/glm-5.1` and
    // resolveParticipants returned 0 participants.
    if (isProviderDisabled(p)) continue;
    try {
      await loadKeyForProvider(p);
    } catch {
      continue;
    }
    inventory.push(...getTextModelsForProvider(p));
  }
  if (inventory.length === 0) return out;

  // EE-driven override: ask the experience brain for the best (model,tier)
  // per role, given accumulated past-performance signals. routeModel returns
  // null when no EE core is installed, in which case role-registry falls
  // back to its tier-preference cold-start logic.
  const eeRouteOverride = async (slot: RoleSlot): Promise<EERouteResult | null> => {
    const task = describeRoleTask(slot);
    try {
      return await eeRouteModel(
        task,
        { role: slot, sessionModel: sessionModelId, source: "product-loop" },
        "muonroi-cli",
      );
    } catch {
      return null;
    }
  };

  const result = await resolveRoles({ inventory, eeRouteOverride });
  if (result.kind !== "ok") return out;
  for (const [slot, a] of Object.entries(result.roles)) {
    out.set(slot as RoleSlot, { modelId: a.model, provider: a.provider, tier: a.tier });
  }
  return out;
}

/**
 * Slot → human-readable task description fed to EE's routeModel. The brain
 * uses this string as the primary classification key, so phrasing matters:
 * keep it specific to the role's actual deliverable.
 */
function describeRoleTask(slot: RoleSlot): string {
  switch (slot) {
    case "PO":
      return "product owner: clarify product spec and acceptance criteria";
    case "Architect":
      return "software architect: design module boundaries and data flow";
    case "Implementer":
      return "implementer: write production code from a spec";
    case "Tester":
      return "tester: design and write unit/integration tests";
    case "Reviewer":
      return "code reviewer: critique code for bugs, perf, and clarity";
    case "Customer":
      return "customer proxy: validate that built feature meets user need";
    default:
      return `role ${String(slot)}`;
  }
}

async function* runShip(opts: ProductLoopOptions): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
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
