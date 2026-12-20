/**
 * src/product-loop/verify-floor-types.ts
 *
 * The deterministic verify floor's data contracts (types only): the verdict, the
 * per-command progress beat, one gate command's evidence (`FloorCheck`), the floor
 * result, and the run / baseline-capture options and capture result. Split out of
 * `verify-floor.ts` (plan: docs/superpowers/plans/2026-12-20-verify-floor-split.md).
 */

import type { TestRunnerFormat } from "./test-failure-parse.js";
import type { FloorDelta, VerifyBaseline } from "./verify-baseline.js";
import type { GateCouldNotRunSignal, NoTestsSignal } from "./verify-result.js";

export type FloorVerdict = "pass" | "fail" | "unavailable";

/**
 * One progress beat from the floor, emitted before and after every gate command.
 *
 * The floor shells out to the project's OWN build and test commands, which on a
 * real repository is minutes of work, not milliseconds. Measured on run
 * `mttwpmu8ee5b`: `captureVerifyFloorBaseline` took 53,133ms and the process-level
 * freeze detector logged `event loop blocked for 53029ms` in the same second —
 * the two numbers are 100ms apart, because the runner used `spawnSync`. The whole
 * TUI was dead for the duration, with nothing on screen to say why.
 *
 * `runFloorCommand` is now `spawn`-based and awaited, so the loop stays free; this
 * callback is what the caller turns into something for the user to look at while
 * it runs. It carries no formatting decisions — the caller owns presentation.
 */
export interface FloorProgress {
  phase: "start" | "done";
  kind: "build" | "test";
  command: string;
  /** 0-based position of this command in the whole planned set. */
  index: number;
  total: number;
  /** Only on `phase: "done"`. */
  ok?: boolean;
  exitCode?: number | null;
  elapsedMs?: number;
}

/** Why the floor produced no evidence. Only ever set when verdict === "unavailable". */
export type FloorUnavailableReason = "disabled" | "no-commands-discovered";

export interface FloorCheck {
  /** Which tier of the recipe this command came from. */
  kind: "build" | "test";
  command: string;
  /** Process exit code; null when the process never produced one (spawn error / signal). */
  exitCode: number | null;
  /** True only when the command ran to completion with exit 0 AND produced evidence. */
  ok: boolean;
  timedOut: boolean;
  /** Populated when the command could not be spawned at all. */
  spawnError?: string;
  /** Tail of combined stdout+stderr, truncated to OUTPUT_TAIL_CHARS. */
  outputTail: string;
  elapsedMs: number;
  /** Set when a test command ran but executed zero tests (see detectNoTestsExecuted). */
  noTests?: NoTestsSignal;
  /**
   * Set when the command never got to run the thing it was meant to run — a
   * missing launcher, module or script (see `detectGateCouldNotRun`). Computed
   * for BOTH tiers: a build gate whose compiler is absent is an un-runnable
   * gate, not a broken build.
   */
  couldNotRun?: GateCouldNotRunSignal;
  /**
   * Failing test identities parsed from this command's FULL output — computed
   * here, before `outputTail` truncates, because a clipped list would make the
   * clipped-away failures look newly-failing on the next run.
   */
  failingTests?: string[];
  /** Which runner grammars produced those identities. Empty when none matched. */
  formats?: TestRunnerFormat[];
  /**
   * Error identities extracted from this command's FULL output (build/typecheck
   * only — see `extractErrorSet`). Always computed for a build command, even
   * when empty; used to attribute a build failure that was ALSO red at baseline.
   */
  errorSet?: string[];
  /**
   * Test coverage parsed from this command's FULL output (test commands only).
   *
   * `null`/absent means NOT MEASURED — the runner printed no coverage summary,
   * which is the normal case (`dotnet test` without `/p:CollectCoverage=true`
   * prints none at all). It is never 0 for that: downstream, 0 means "measured,
   * and nothing is covered" and blocks the engineering floor. Parsed from the
   * full output for the same reason `failingTests` is — `outputTail` truncates,
   * and a clipped-away summary would read as "not measured".
   */
  coverage?: number | null;
}

export interface VerifyFloorResult {
  verdict: FloorVerdict;
  /** Set only when verdict === "unavailable". */
  unavailableReason?: FloorUnavailableReason;
  checks: FloorCheck[];
  commandsDiscovered: { build: string[]; test: string[] };
  elapsedMs: number;
  /** Human/agent-readable summary, safe to splice into sprint feedback. */
  detail: string;
  /**
   * How the verdict was reached: which comparison rule applied, what newly
   * failed, and what was tolerated. Absent only when verdict === "unavailable".
   */
  delta?: FloorDelta;
  /**
   * Coverage this run actually MEASURED from the project's own test output, or
   * null when nothing measurable was printed.
   *
   * This is the only non-model source of the number: `VerifyRecipe.coverage` is
   * otherwise whatever the verify sub-agent hand-wrote into its recipe JSON
   * (`normalizeVerifyRecipe`, src/verify/recipes.ts). `sprint-runner.ts`
   * overwrites the asserted figure with this one before the done-gate reads it,
   * so a measurement always beats an assertion.
   *
   * When several test commands each report a figure they cover disjoint
   * assemblies/packages and no arithmetic combines them honestly, so this is the
   * MAXIMUM of the non-null ones. That is the principled choice for the only
   * question the gates ask of it: a maximum of 0 means EVERY command that
   * measured measured zero, which is the sole condition under which "nothing is
   * covered" is a truthful claim.
   */
  measuredCoverage: number | null;
}

export interface RunVerifyFloorOpts {
  /** Working tree to discover commands in and execute them from. */
  cwd: string;
  /** Per-command wall-clock budget in ms. Defaults to MUONROI_SPRINT_FLOOR_TIMEOUT_MS or 10 min. */
  timeoutMs?: number;
  /**
   * Bypass the `MUONROI_SPRINT_VERIFY_FLOOR` env gate. Tests use this to drive
   * the real code path without mutating process.env. Mirrors the `forceEnable`
   * convention in `sprint-self-verify.ts`.
   */
  forceEnable?: boolean;
  /**
   * Explicit command override, used only by tests that need a deterministic
   * command set. Production always discovers from disk.
   */
  commandsOverride?: { build: string[]; test: string[] };
  /**
   * The HUMAN-READABLE in-tree copy. Cross-checked against the witness below,
   * and used as the baseline only when no witness exists. When neither resolves
   * the floor applies the ABSOLUTE rule and says so.
   */
  baselinePath?: string | null;
  /**
   * The AUTHORITATIVE out-of-tree copy. Defaults to
   * `floorBaselineWitnessPath(runId)` when a run id is known; pass `null` to run
   * in-tree-only. See the header of `verify-baseline.ts` for why this exists.
   */
  witnessPath?: string | null;
  /** The /ideal run asking. A baseline stamped with a different run id is rejected. */
  runId?: string;
  /** Per-command progress beats, so a caller can keep the UI alive. See FloorProgress. */
  onProgress?: (p: FloorProgress) => void;
}

export interface CaptureBaselineOpts {
  /** Working tree to discover commands in and execute them from. */
  cwd: string;
  /** The /ideal run this baseline belongs to. Stamped into the record. */
  runId: string;
  /** Run directory root — the baseline is written to `<flowDir>/runs/<runId>/verify-baseline.json`. */
  flowDir?: string;
  /** Explicit destination, overriding flowDir. */
  baselinePath?: string;
  /**
   * Where the AUTHORITATIVE copy goes. Defaults to
   * `floorBaselineWitnessPath(runId)`; `null` writes the in-tree copy only.
   */
  witnessPath?: string | null;
  timeoutMs?: number;
  commandsOverride?: { build: string[]; test: string[] };
  /** Per-command progress beats, so a caller can keep the UI alive. See FloorProgress. */
  onProgress?: (p: FloorProgress) => void;
}

export interface CaptureBaselineResult {
  baseline: VerifyBaseline;
  /** The in-tree, human-readable copy. */
  path: string;
  /** The out-of-tree authoritative copy, or null when none could be written. */
  witnessPath: string | null;
  elapsedMs: number;
}
