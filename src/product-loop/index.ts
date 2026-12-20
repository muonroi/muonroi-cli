/**
 * `/ideal` entry point. `runProductLoop` dispatches the request once
 * (route-dispatch.ts) and announces the run's end exactly once, as the
 * agent-runtime `run-finished` event: approved / halted / error from the
 * result, `threw` from an escaping exception, `abandoned` when the consumer
 * stops iterating. Everything a run DOES lives in the sibling modules.
 *
 * One job: the run envelope. Also re-exports the option/result types.
 */
import type { StreamChunk } from "../types/index.js";
import type { ProductLoopOptions, ProductLoopResult, RunIdSink } from "./product-loop-options.js";
import { dispatchProductLoop } from "./route-dispatch.js";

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
