import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { logger } from "../utils/logger.js";

export function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(n) && n > 0) return n;
  return fallback;
}

/**
 * FLOOR of the verify stage's budget (ms). Override with
 * MUONROI_SPRINT_VERIFY_TIMEOUT_MS — the same variable that used to set the
 * whole (flat) budget, with its exact parse semantics preserved: a non-positive
 * or unparseable value falls back to the default rather than disabling the
 * watchdog. This stage has never had a `<= 0` disable and does not gain one
 * here; an unbounded verify is the hang this watchdog exists for.
 *
 * 600s is retained as the floor because it is the bound that was already in
 * production. A derived budget must never come out SMALLER than the constant it
 * replaces, or a repository with a cheap build would newly start losing sprints
 * that pass today. It also covers the part of the stage that does NOT scale with
 * the repo: the verify sub-agent's own LLM turns cost roughly the same whatever
 * the project's size, so scaling alone under-serves a tiny baseline.
 */
export function getVerifyBudgetFloorMs(): number {
  return envPositiveInt("MUONROI_SPRINT_VERIFY_TIMEOUT_MS", 10 * 60 * 1000);
}

/**
 * How many times this run's own measured verify baseline the stage may take.
 * Override with MUONROI_SPRINT_VERIFY_BUDGET_MULTIPLIER.
 *
 * DERIVATION, from the four measured runs of one task. Verify-stage durations
 * (`sprint_stage verification` → `sprint_stage judgment`, `interaction_logs`):
 *
 *     run mttwpmu8ee5b   sprint1 186s   sprint2 230s
 *     run mtv9v1xu7615   sprint1 412s   sprint2 340s
 *     run mtw9mpjt1ce3   sprint1 464s   sprint2 600s  ← cut by the flat cap
 *
 * The only run with a recorded baseline cost is `mttwpmu8ee5b`: 53,133ms
 * (`verify-floor.ts:87`). Against it those durations are 3.50x and 4.33x for its
 * own two sprints, 8.73x for the largest UNCENSORED observation anywhere in the
 * table (464s), and >= 11.29x for the censored one (600s is a lower bound — the
 * stage was killed, so its true duration is unknown).
 *
 * 20x sits ~1.8x above that censored lower bound. The headroom is the point: the
 * defect being fixed is that verify cost GROWS as a run accumulates code, so the
 * multiplier must cover growth beyond the largest value ever observed, not just
 * match it.
 *
 * HONEST LIMIT OF THIS EVIDENCE: runs `mtv9v1xu7615` and `mtw9mpjt1ce3` have no
 * recorded baseline cost of their own, so their 8.73x / 11.29x ratios assume a
 * baseline comparable to `mttwpmu8ee5b`'s on the same task. Once `elapsedMs` is
 * being persisted (this change) a future run can compute its own ratios and this
 * constant can be re-derived from same-run pairs instead.
 */
export function getVerifyBudgetMultiplier(): number {
  const raw = process.env.MUONROI_SPRINT_VERIFY_BUDGET_MULTIPLIER;
  const n = raw ? Number(raw) : Number.NaN;
  if (Number.isFinite(n) && n > 0) return n;
  return 20;
}

/**
 * ABSOLUTE ceiling on the derived budget (ms). Override with
 * MUONROI_SPRINT_VERIFY_CEILING_MS.
 *
 * A derived bound still needs a hard stop, or a pathological baseline sets a
 * budget no hang could ever reach. 60 min is chosen to sit above the slowest
 * verify this code can legitimately produce: `getFloorTimeoutMs()` allows 600s
 * PER COMMAND, and the recipe measured here is three of them (`dotnet restore`
 * -> `dotnet build` -> `dotnet test`), so 1800s of command time alone is
 * reachable without anything being wrong. It is also the same 60 min
 * `getIsolatedImplCeilingMs()` uses for the neighbouring stage.
 *
 * Inside an `/ideal` run there is no absolute ceiling (user decision: no
 * limits). The clamp it performs is the arbitrary half of the budget — it
 * overrides a bound this run MEASURED from its own build+test cost with a
 * constant chosen for a different repository. What survives is the derived
 * budget itself, and inside `/ideal` `runVerifyWithWatchdog` applies it as a
 * SILENCE window rather than a total (see there), so a stage that is still
 * reporting progress is never cut while a stage reporting nothing still is.
 */
export function getVerifyBudgetCeilingMs(): number {
  if (isIdealRunUnlimited()) return Number.POSITIVE_INFINITY;
  return envPositiveInt("MUONROI_SPRINT_VERIFY_CEILING_MS", 60 * 60 * 1000);
}

/** Which term of the clamp produced the budget. Reported, never diagnosed. */
export type VerifyBudgetBasis = "no-baseline" | "baseline-derived" | "floor" | "ceiling";

export interface VerifyBudget {
  /** The bound actually armed. */
  budgetMs: number;
  basis: VerifyBudgetBasis;
  /** This run's measured build+test cost, or null when none was recorded. */
  baselineMs: number | null;
  /** `baselineMs * multiplier`, before clamping. Null when there was no baseline. */
  derivedMs: number | null;
  multiplier: number;
  floorMs: number;
  ceilingMs: number;
}

/**
 * Size the verify stage's watchdog from the work it is measuring.
 *
 * THE DEFECT THIS REPLACES: a flat 600s. The stage shells out to the project's
 * own build/test recipe, so its cost grows with the amount of code the run has
 * produced — the budget was fixed while the work it bounds grew monotonically,
 * which punishes progress: the further a run gets, the likelier verify is
 * killed. On sprint 2 of run `mtw9mpjt1ce3` it fired on a sprint that had
 * ALREADY SUCCEEDED (every compile error fixed, `dotnet build` green with 0
 * errors, confirmed by hand afterwards) and recorded it as `verify: "ERROR"`.
 * Because both the criteria judge and the F5 goal gate are gated on
 * `verifyVerdict === "PASS"`, that one number kept `CriteriaMet` at 0 for every
 * sprint of all four runs and the goal gate never executed in production at all.
 *
 * WHY SCALED-FROM-BASELINE AND NOT A CONSTANT IDLE WINDOW. The neighbouring
 * isolated implementation stage was converted from a flat budget to
 * silence-plus-ceiling (`withIsolatedImplDeadline`), and the same signal is wired
 * here — this stage's `onProgress` is handed straight to `runTaskRequest` as its
 * `onActivity` (`verify/orchestrator.ts:164`). But the two stages differ in the
 * DENSITY of that signal, and density is what makes an idle rule work:
 *
 *   - On the impl stage it is dense: 196 events across 900s, a mean gap of
 *     4.6s (measured, run `mtv9v1xu7615`). Silence there really is silence.
 *   - On the verify stage the dominant cost IS one tool call — `dotnet test`
 *     across ~36 assemblies — so the longest silent gap is a large fraction of
 *     the stage, and it is precisely the quantity that grows with the codebase.
 *     A CONSTANT idle window would have to exceed the longest single command,
 *     i.e. be tuned to the same growing number the flat budget got wrong.
 *
 * So the window is not a constant: it is derived from a measurement of that same
 * command set. `captureVerifyFloorBaseline` already runs the project's build and
 * test commands once, at run start, before any sprint has touched the tree, and
 * inside `/ideal` `runVerifyWithWatchdog` arms that derived number as a SILENCE
 * window rather than a total.
 *
 * WHAT THE ACTIVITY SIGNAL IS FOR, AND THE DEFECT THAT MADE IT DECORATIVE. The
 * sentence that stood here said activity "does not decide, because on this stage
 * it cannot". That was written while the signal was structurally EMPTY: the
 * `onActivity` this stage passes was dropped by the implementation on the other
 * side (`buildVerifyAgent.runTaskRequest` took only `req`), so the only events
 * ever recorded were the parent's own preparation beats — the last of which,
 * "Running verify sub-agent", fires immediately BEFORE the child starts. A silence
 * window anchored on that is a TOTAL budget on the child wearing a silence label,
 * and it cut run `muc2joffe506` sprint 1 while the child was 6.3x inside the bound.
 *
 * With the callback honoured, the density question is answerable by measurement
 * instead of argument. That run's child session `9f04faf649b3` logged 76
 * `tool_call` and 77 `tool_result` rows inside the window the parent was silent
 * for, and the LARGEST gap between consecutive tool events was 125.8s against the
 * 786.6s armed budget. The budget, multiplier, floor and ceiling are all unchanged
 * by that wiring — what changed is that the window now measures the child. Pinned
 * by `__tests__/verify-child-liveness.test.ts`, which also pins the property most
 * easily lost here: a child that is alive and producing nothing is still cut.
 *
 * `baselineMs === null` (no baseline captured, an older record, a different
 * run's) yields exactly the previous behaviour: the 600s floor.
 */
export function computeVerifyBudget(
  baselineMs: number | null,
  opts: { multiplier?: number; floorMs?: number; ceilingMs?: number } = {},
): VerifyBudget {
  const multiplier = opts.multiplier ?? getVerifyBudgetMultiplier();
  const floorMs = opts.floorMs ?? getVerifyBudgetFloorMs();
  // A ceiling below the floor would silently undercut the bound that already
  // shipped, so the floor wins that contradiction.
  const ceilingMs = Math.max(opts.ceilingMs ?? getVerifyBudgetCeilingMs(), floorMs);
  const base = { baselineMs, multiplier, floorMs, ceilingMs };

  if (baselineMs === null || !Number.isFinite(baselineMs) || baselineMs <= 0) {
    return { ...base, baselineMs: null, derivedMs: null, budgetMs: floorMs, basis: "no-baseline" };
  }
  const derivedMs = baselineMs * multiplier;
  if (derivedMs < floorMs) return { ...base, derivedMs, budgetMs: floorMs, basis: "floor" };
  if (derivedMs > ceilingMs) return { ...base, derivedMs, budgetMs: ceilingMs, basis: "ceiling" };
  return { ...base, derivedMs, budgetMs: derivedMs, basis: "baseline-derived" };
}

/**
 * What the verify watchdog ACTUALLY observed, as of the moment it fired.
 * Populated from the stage's own progress callback — the only signal the sprint
 * has about it — so the timeout message can state facts instead of a narrative.
 */
export interface VerifyStageObservation {
  /**
   * Progress notifications seen: the orchestration's own preparation beats, PLUS
   * one per forward-progress chunk from the verify child (its tool calls and tool
   * results — see `CollectNestedTurnOptions.onActivity`).
   *
   * The child half used to be missing, which is what made a healthy stage and a
   * hung one the same observation. Run `muc2joffe506` sprint 1 reported "observed
   * 4 stage activity event(s)" — the 4 preparation beats — while the child logged
   * 302 rows in that same window and worked 9.7 min past the abandonment.
   */
  events: number;
  /** `Date.now()` of the most recent one, or null when none ever arrived. */
  lastEventAtMs: number | null;
  /** The text of that most recent one, verbatim. Null when none arrived. */
  lastDetail: string | null;
  /**
   * Milliseconds of this window the watchdog OBSERVED a blocking human card open
   * (`isInteractivePaused()`), sampled on the re-arm poll so it is accurate to
   * within one poll interval. Optional so a caller that never measured it says
   * nothing rather than claiming zero.
   *
   * A stage waiting on a human is not a silent stage. Reporting the two facts
   * apart is the whole point: run `muc2joffe506` sprint 2 was cut at the 600s
   * silence bound while an `ask_user` card had been open since 14:50:21.922Z.
   */
  humanPauseMs?: number;
}

/**
 * The verify-stage timeout message.
 *
 * It reports ONLY what was measured. The text this replaces asserted a cause on
 * every single timeout — verbatim from run `mtw9mpjt1ce3`:
 *
 *     verify-timeout: verify stage exceeded 600s watchdog and was aborted
 *     (sprint 2, run mtw9mpjt1ce3) - likely a hung sandbox checkpoint (shuru)
 *     or a verify sub-agent LLM call with no TTFB timeout
 *
 * NEITHER GUESS WAS TRUE. The sandbox was fine and the build had already
 * succeeded; the sprint was finished and green when the clock cut it. This is
 * the same anti-pattern `buildIsolatedImplTimeoutMessage` documents next door,
 * where a canned narrative carried over from a different incident cost a later
 * investigation an entire hypothesis. Never restate a cause here.
 *
 * `basis` is not a diagnosis: it names WHICH term of the clamp set the bound, so
 * a reader can tell "this project measured slow and still overran" from "no
 * baseline was recorded, so it got the default".
 */
export function buildVerifyTimeoutMessage(args: {
  sprintN: number;
  runId: string;
  budget: VerifyBudget;
  elapsedMs: number;
  observation?: VerifyStageObservation;
  firedAtMs?: number;
  /**
   * What the budget bounded. `"total"` is the default and the normal-chat
   * behaviour; `"silence"` is the `/ideal` shape, where the same number is
   * measured from the last observed activity event instead of from the start.
   * Naming it matters for the same reason `cause` does next door: "ran too long"
   * and "went quiet" are different observations that call for different steps.
   */
  mode?: "total" | "silence";
}): string {
  const { sprintN, runId, budget, elapsedMs, observation } = args;
  const firedAt = args.firedAtMs ?? Date.now();
  const mode = args.mode ?? "total";
  const ceilingLabel = Number.isFinite(budget.ceilingMs) ? `${Math.round(budget.ceilingMs / 1000)}s` : "none";
  const s = (ms: number) => (ms / 1000).toFixed(1);
  const parts: string[] = [
    mode === "silence"
      ? `verify stage reported nothing for ${Math.round(budget.budgetMs / 1000)}s (sprint ${sprintN}, run ${runId}) ` +
        `and was aborted after ${s(elapsedMs)}s — this was a SILENCE budget, not a total`
      : `verify stage exceeded its ${Math.round(budget.budgetMs / 1000)}s budget (sprint ${sprintN}, run ${runId}) ` +
        `and was aborted after ${s(elapsedMs)}s`,
  ];

  switch (budget.basis) {
    case "baseline-derived":
      parts.push(
        `budget = this run's measured verify baseline ${s(budget.baselineMs as number)}s x ${budget.multiplier} ` +
          `= ${s(budget.derivedMs as number)}s (floor ${Math.round(budget.floorMs / 1000)}s, ` +
          `ceiling ${ceilingLabel})`,
      );
      break;
    case "floor":
      parts.push(
        `budget = the ${Math.round(budget.floorMs / 1000)}s FLOOR — derived ${s(budget.derivedMs as number)}s ` +
          `(baseline ${s(budget.baselineMs as number)}s x ${budget.multiplier}) was below it`,
      );
      break;
    case "ceiling":
      parts.push(
        `budget = the ${ceilingLabel} CEILING — derived ${s(budget.derivedMs as number)}s ` +
          `(baseline ${s(budget.baselineMs as number)}s x ${budget.multiplier}) was above it`,
      );
      break;
    default:
      parts.push(
        `budget = the ${Math.round(budget.floorMs / 1000)}s floor; no verify baseline cost was recorded for this ` +
          "run, so nothing could be derived from it",
      );
      break;
  }

  if (!observation) {
    parts.push("no stage activity was instrumented for this call, so nothing further was observed");
  } else if (observation.events === 0 || observation.lastEventAtMs === null) {
    parts.push("observed 0 stage activity events — nothing was seen coming from the verify stage");
  } else {
    const sinceLastMs = Math.max(0, firedAt - observation.lastEventAtMs);
    parts.push(
      `observed ${observation.events} stage activity event(s), the last one ${s(sinceLastMs)}s before the ` +
        `deadline (at ${new Date(observation.lastEventAtMs).toISOString()}), reading: ` +
        `"${(observation.lastDetail ?? "").slice(0, 200)}"`,
    );
  }

  // A human card holding the stage open is a DIFFERENT fact from a silent stage,
  // and the two were indistinguishable in the text this replaces. Stated as a
  // measurement (sampled on the re-arm poll), never as a cause.
  const humanPauseMs = observation?.humanPauseMs ?? 0;
  if (humanPauseMs > 0) {
    parts.push(
      `a human question was open for ${s(humanPauseMs)}s of that window — the budget did not run while it was, ` +
        "so this deadline was reached on non-paused time",
    );
  }

  parts.push("cause not diagnosed — only the observations above were measured");
  return parts.join("; ");
}

/**
 * Resolve this sprint's verify budget from the run's own baseline record.
 *
 * Never throws: a budget that cannot be derived falls back to the floor, which
 * is exactly the behaviour that shipped before it was derivable at all.
 */
export async function resolveVerifyBudget(flowDir: string | undefined, runId: string): Promise<VerifyBudget> {
  if (!flowDir) return computeVerifyBudget(null);
  try {
    const [{ readBaselineVerifyCostMs }, { verifyBaselinePath }] = await Promise.all([
      import("./verify-floor.js"),
      import("./verify-baseline.js"),
    ]);
    const baselineMs = await readBaselineVerifyCostMs(verifyBaselinePath(flowDir, runId), runId);
    return computeVerifyBudget(baselineMs);
  } catch (err) {
    logger.error("orchestrator", "[sprint-runner] could not derive the verify budget — falling back to the floor", {
      runId,
      flowDir,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
    });
    return computeVerifyBudget(null);
  }
}
