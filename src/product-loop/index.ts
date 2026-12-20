import type { StreamChunk } from "../types/index.js";
import { logger } from "../utils/logger.js";
import type { ProductLoopOptions, ProductLoopResult, RunIdSink } from "./product-loop-options.js";
import { runHotPath } from "./run-hot-path.js";
import { runReview, runStatus } from "./run-inspect.js";
import { runMaintain } from "./run-maintain.js";
import { runResume } from "./run-resume.js";
import { readRunSpendUsd } from "./run-spend.js";
import { runStart } from "./run-start.js";
import { runAbort, runShip } from "./run-terminal-commands.js";

export type { ProductLoopFlags, ProductLoopOptions, ProductLoopResult } from "./product-loop-options.js";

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

// ── Subcommands: status / resume / abort / ship ─────────────────────────────
