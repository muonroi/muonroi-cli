/**
 * src/product-loop/verify-floor.ts
 *
 * The DETERMINISTIC verify floor for the /ideal sprint loop.
 *
 * ## Why this exists
 *
 * Before this module, a sprint's verify verdict came entirely from an LLM
 * sub-agent narrating its own run: `sprint-runner.ts` calls
 * `runVerifyOrchestration` (`src/verify/orchestrator.ts:129`), which builds a
 * prompt and runs `agent.runTaskRequest({ agent: "verify", ... })`. The verdict
 * is then `parseVerifyResult`, which PASSES as soon as the model's narration
 * contains the literal string `VERIFY_PASS`. No command's exit code was ever
 * consulted. A sprint could therefore commit code that does not compile, add a
 * test file whose imports do not resolve, and still be scored PASS.
 *
 * This floor runs the project's OWN gates and treats their exit codes as
 * authoritative. The LLM's opinion is only allowed to confirm a PASS the
 * commands already earned; it can never manufacture one.
 *
 * ## Anti-gaming: commands come from disk, not from the model
 *
 * The commands are re-derived from the working tree via
 * `inferVerifyProjectProfile(cwd)` (`src/verify/recipes.ts:558`) — the same
 * package.json / pyproject / go.mod / Cargo.toml / *.sln / Makefile probing the
 * verify recipe already uses. They are deliberately NOT taken from the
 * `VerifyRecipe` the verify sub-agent returned: that recipe is model-influenced,
 * so a model that emitted `testCommands: []` would silently disarm its own gate.
 * Disk-derived commands are unspoofable from inside the turn.
 *
 * Nothing here is hardcoded per-project: this module never names `tsc`,
 * `vitest`, `pytest` or any script. It executes whatever the project declares.
 *
 * ## What is deliberately NOT run
 *
 * `installCommands` / `bootstrapCommands` / `shellInitCommands` are environment
 * setup, not gates. Running them would mutate `node_modules` (or the host) as a
 * side effect of scoring a sprint, so the floor executes only the recipe's
 * build/typecheck and test commands.
 *
 * ## What it gates AGAINST: the delta, not zero
 *
 * The floor used to require ZERO failing tests. That is only satisfiable in a
 * repository whose suite is already green, so in any real project with
 * pre-existing failures the gate could never open — see the measured evidence in
 * `verify-baseline.ts`. It now compares the run's result against a baseline
 * captured before the loop started changing things, and fails only on a
 * REGRESSION. With no usable baseline it falls back to the absolute comparison
 * (fail-closed) and says so; the defence of that direction is in
 * `verify-baseline.ts`.
 */

import { logger } from "../utils/logger.js";
import { computeFloorDelta, isToleratedTestFailure, loadFloorBaseline } from "./verify-baseline.js";
import { resolveWitnessPath } from "./verify-floor-baseline-io.js";
import { resolveFloorCommands, resolveFloorEcosystem } from "./verify-floor-commands.js";
import { areFloorTestsEnabled, getFloorTimeoutMs, isFloorEnabled } from "./verify-floor-config.js";
import { runFloorCommand } from "./verify-floor-gate.js";
import { computeChangedFilesSinceBaseline, readGitIdentity } from "./verify-floor-git.js";
import { formatFloorDetail } from "./verify-floor-report.js";
import type { FloorCheck, FloorVerdict, RunVerifyFloorOpts, VerifyFloorResult } from "./verify-floor-types.js";
import type { VerifyVerdict } from "./verify-result.js";

export { captureVerifyFloorBaseline, readBaselineVerifyCostMs } from "./verify-floor-baseline-io.js";

export { isStyleGate, resolveFloorCommands, resolveFloorEcosystem } from "./verify-floor-commands.js";
export {
  areFloorTestsEnabled,
  areStyleGatesBlocking,
  getFloorTimeoutMs,
  isFloorEnabled,
} from "./verify-floor-config.js";
export { runFloorCommand } from "./verify-floor-gate.js";
export { readGitIdentity } from "./verify-floor-git.js";

export type {
  CaptureBaselineOpts,
  CaptureBaselineResult,
  FloorCheck,
  FloorProgress,
  FloorUnavailableReason,
  FloorVerdict,
  RunVerifyFloorOpts,
  VerifyFloorResult,
} from "./verify-floor-types.js";

/**
 * Fold the per-command coverage figures into the one number the gates read.
 *
 * Returns null when NOTHING measured — never 0, because 0 means "measured, and
 * nothing is covered" and blocks the engineering floor. See
 * `VerifyFloorResult.measuredCoverage` for why the fold is a maximum.
 */
export function foldMeasuredCoverage(checks: FloorCheck[]): number | null {
  const measured = checks
    .map((c) => c.coverage)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (measured.length === 0) return null;
  return Math.max(...measured);
}

/**
 * Run the project's own gates and return a verdict backed by real exit codes.
 *
 * Build/typecheck commands run first so a compile error fails fast before the
 * (far more expensive) test tier is paid for.
 */
export async function runVerifyFloor(opts: RunVerifyFloorOpts): Promise<VerifyFloorResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? getFloorTimeoutMs();

  if (!isFloorEnabled(opts.forceEnable)) {
    const base = {
      verdict: "unavailable" as const,
      unavailableReason: "disabled" as const,
      checks: [],
      commandsDiscovered: { build: [], test: [] },
      elapsedMs: Date.now() - started,
      measuredCoverage: null,
    };
    logger.warn(
      "orchestrator",
      "[verify-floor] disabled via MUONROI_SPRINT_VERIFY_FLOOR — no deterministic evidence for this sprint",
      { operation: "runVerifyFloor", cwd: opts.cwd },
    );
    return { ...base, detail: formatFloorDetail(base, false) };
  }

  const commandsDiscovered = opts.commandsOverride ?? resolveFloorCommands(opts.cwd);
  const testsSkipped = !areFloorTestsEnabled();
  const testCommands = testsSkipped ? [] : commandsDiscovered.test;
  const planned: Array<{ kind: "build" | "test"; command: string }> = [
    ...commandsDiscovered.build.map((command) => ({ kind: "build" as const, command })),
    ...testCommands.map((command) => ({ kind: "test" as const, command })),
  ];

  if (planned.length === 0) {
    const base = {
      verdict: "unavailable" as const,
      unavailableReason: "no-commands-discovered" as const,
      checks: [],
      commandsDiscovered,
      elapsedMs: Date.now() - started,
      measuredCoverage: null,
    };
    logger.warn(
      "orchestrator",
      `[verify-floor] no build/test command discoverable in ${opts.cwd} — the sprint verdict has no deterministic evidence behind it`,
      { operation: "runVerifyFloor", cwd: opts.cwd },
    );
    return { ...base, detail: formatFloorDetail(base, testsSkipped) };
  }

  // Load the baseline BEFORE running anything: whether a red test command is a
  // regression or an inherited failure decides whether the loop below may keep
  // going, and re-reading it per command would let a mid-run edit change the rule.
  const git = readGitIdentity(opts.cwd);
  const loaded = await loadFloorBaseline({
    baselinePath: opts.baselinePath ?? null,
    witnessPath: resolveWitnessPath(opts.witnessPath, opts.runId),
    cwd: opts.cwd,
    commands: commandsDiscovered,
    runId: opts.runId,
    gitBranch: git.branch,
  });

  // Resolved once, only when a test command will actually run — it is a second
  // disk probe and it feeds nothing but the coverage grammar.
  const ecosystem = testCommands.length > 0 ? (resolveFloorEcosystem(opts.cwd) ?? undefined) : undefined;

  const checks: FloorCheck[] = [];
  for (const { kind, command } of planned) {
    opts.onProgress?.({ phase: "start", kind, command, index: checks.length, total: planned.length });
    const check = await runFloorCommand(kind, command, opts.cwd, timeoutMs, ecosystem);
    checks.push(check);
    opts.onProgress?.({
      phase: "done",
      kind,
      command,
      index: checks.length - 1,
      total: planned.length,
      ok: check.ok,
      exitCode: check.exitCode,
      elapsedMs: check.elapsedMs,
    });
    // Stop early only when the verdict genuinely cannot recover. A test command
    // whose every failure was already failing at baseline is NOT such a case —
    // breaking there would reinstate the absolute gate through the back door.
    if (!isToleratedTestFailure(check, loaded.baseline)) break;
  }

  // Only meaningful (and only costs another git call) when a baseline actually
  // applied — used solely to attribute a build failure that was ALSO red at
  // baseline (see attributeBuildFailure).
  const changedFilesSinceBaseline = loaded.baseline
    ? computeChangedFilesSinceBaseline(opts.cwd, loaded.baseline)
    : null;
  const delta = computeFloorDelta(checks, loaded, changedFilesSinceBaseline);
  const measuredCoverage = foldMeasuredCoverage(checks);
  const base = {
    verdict: delta.verdict as FloorVerdict,
    checks,
    commandsDiscovered,
    elapsedMs: Date.now() - started,
    delta,
    measuredCoverage,
  };
  logger.info(
    "orchestrator",
    measuredCoverage === null
      ? "[verify-floor] no coverage figure in the test output — coverage is UNMEASURED for this sprint (this does not block the engineering floor)"
      : `[verify-floor] measured coverage ${(measuredCoverage * 100).toFixed(1)}% from the project's own test output`,
    { operation: "runVerifyFloor", cwd: opts.cwd, ecosystem: ecosystem ?? null, measuredCoverage },
  );
  if (delta.verdict === "fail") {
    logger.error(
      "orchestrator",
      `[verify-floor] runVerifyFloor: FAIL (${delta.failureKind}) via ${delta.rule} rule in ${opts.cwd} — ${delta.newlyFailing.length} newly failing, ${delta.preExisting.length} pre-existing ignored`,
      { operation: "runVerifyFloor", cwd: opts.cwd, failedCommand: delta.failedCommand },
    );
  }
  return { ...base, detail: formatFloorDetail(base, testsSkipped) };
}

/**
 * Fold the floor's result into the sprint verdict.
 *
 * The floor is authoritative in BOTH directions — but only over the verdicts it
 * is entitled to speak for, and only when it actually ran.
 *
 * ## Why it now upgrades, and why that was the whole bug
 *
 * The floor used to run only when the model had already claimed PASS, so it
 * could veto but never admit. Measured, run `mttwpmu8ee5b`: the baseline was
 * captured successfully (`buildOk=true`, 31 pre-existing failures, 53s of real
 * work) and then never read, because the model's verdict came back UNKNOWN
 * rather than PASS. Both sprints ended `failedCondition: "engineering_floor"`,
 * `score: 0`, and the run shipped nothing — gated by a model narration while a
 * green delta from the project's own build and test commands sat unused.
 *
 * ## UNKNOWN and FAIL are NOT the same input, and are not treated the same
 *
 * - `UNKNOWN` is the ABSENCE of a claim: the sub-agent emitted neither verdict
 *   marker (it ran out of steps, wandered, or its narration was polluted). There
 *   is nothing to contradict, so the floor may supply the verdict the model
 *   failed to. Exit codes are strictly better evidence than silence.
 * - `FAIL` is a POSITIVE claim: the sub-agent looked at its own run and reported
 *   failure. Overriding that is a categorically stronger and more dangerous
 *   assertion — the model may have observed something the floor's command set
 *   cannot (a smoke step, a browser phase, a runtime crash outside the test
 *   runner). A green build does not disprove it. So FAIL is never upgraded.
 * - `ERROR` means the verify machinery itself broke (`tr.error` set). The floor
 *   speaks to the code under test, not to the harness that could not run, so it
 *   is never upgraded either.
 *
 * ## What is unchanged
 *
 * - A floor FAIL still overrides a claimed PASS (the original downgrade).
 * - A floor that could NOT run (`unavailable`) changes nothing in either
 *   direction: it must not manufacture a FAIL (that would brick every project
 *   the recipe profiler does not recognise, and every greenfield sprint 1), and
 *   it obviously cannot manufacture a PASS. It only returns a note saying, in
 *   the sprint's own transcript, that nothing deterministic stands behind the
 *   verdict.
 */
export function applyVerifyFloor(
  current: VerifyVerdict,
  floor: VerifyFloorResult,
): { verdict: VerifyVerdict; downgraded: boolean; upgraded: boolean; note: string } {
  // No evidence either way — today's behaviour, deliberately preserved.
  if (floor.verdict === "unavailable") {
    return { verdict: current, downgraded: false, upgraded: false, note: floor.detail };
  }

  if (floor.verdict === "fail") {
    // Only a claimed PASS is contradicted. FAIL is already FAIL; ERROR and
    // UNKNOWN both already fail the engineering floor, and rewriting them here
    // would change failure-signature routing for no gain in the verdict.
    if (current === "PASS") {
      return { verdict: "FAIL", downgraded: true, upgraded: false, note: floor.detail };
    }
    return { verdict: current, downgraded: false, upgraded: false, note: floor.detail };
  }

  // floor.verdict === "pass" — the project's own build/typecheck and test
  // commands ran to completion and produced no regression against the baseline.
  if (current === "UNKNOWN") {
    return { verdict: "PASS", downgraded: false, upgraded: true, note: floor.detail };
  }
  return { verdict: current, downgraded: false, upgraded: false, note: floor.detail };
}
