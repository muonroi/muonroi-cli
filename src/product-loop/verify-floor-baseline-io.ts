/**
 * src/product-loop/verify-floor-baseline-io.ts
 *
 * The verify floor's own baseline record I/O: which out-of-tree witness applies
 * (one definition for capture and load), capturing the project's pre-existing
 * failure set at run start (witness first, then the in-tree copy), and reading
 * back the measured cost of one build+test pass. The record's format and the
 * delta rules live in `verify-baseline.ts`. Split out of `verify-floor.ts`
 * (plan: docs/superpowers/plans/2026-12-20-verify-floor-split.md).
 */

import { promises as fsp } from "node:fs";
import { logger } from "../utils/logger.js";
import {
  buildFailureSignature,
  floorBaselineWitnessPath,
  VERIFY_BASELINE_VERSION,
  type VerifyBaseline,
  type VerifyBaselineCommandResult,
  verifyBaselinePath,
  writeVerifyBaseline,
} from "./verify-baseline.js";
import { resolveFloorCommands } from "./verify-floor-commands.js";
import { getFloorTimeoutMs } from "./verify-floor-config.js";
import { runFloorCommand } from "./verify-floor-gate.js";
import { readGitIdentity } from "./verify-floor-git.js";
import type { CaptureBaselineOpts, CaptureBaselineResult } from "./verify-floor-types.js";

/**
 * One definition of "which out-of-tree witness applies", shared by the capture
 * and the load so the two can never look in different places. An explicit value
 * (including `null`, meaning in-tree-only) always wins; otherwise it is derived
 * from the run id, and a caller with no run id gets none.
 */
export function resolveWitnessPath(explicit: string | null | undefined, runId: string | undefined): string | null {
  if (explicit !== undefined) return explicit;
  return runId ? floorBaselineWitnessPath(runId) : null;
}

/**
 * Capture the project's PRE-EXISTING failure set, to be gated against later.
 *
 * This must run BEFORE the loop starts changing the working tree — a baseline
 * captured after sprint 1 has already committed would launder that sprint's own
 * breakage into "pre-existing", which is exactly the hole the record's runId /
 * commit / command stamping exists to keep visible.
 *
 * It runs the same disk-derived commands the floor runs, so the two sets are
 * comparable by construction. It never throws on a red result: a red baseline is
 * the normal case in a real repository and is the whole point of capturing one.
 */
export async function captureVerifyFloorBaseline(opts: CaptureBaselineOpts): Promise<CaptureBaselineResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? getFloorTimeoutMs();
  const commands = opts.commandsOverride ?? resolveFloorCommands(opts.cwd);
  const destination =
    opts.baselinePath ??
    (opts.flowDir
      ? verifyBaselinePath(opts.flowDir, opts.runId)
      : (() => {
          throw new Error("captureVerifyFloorBaseline: one of baselinePath or flowDir is required");
        })());

  const results: VerifyBaselineCommandResult[] = [];
  let buildOk = true;
  let unattributable = false;
  const failingTests = new Set<string>();

  const plannedTotal = commands.build.length + commands.test.length;
  let plannedIndex = 0;
  for (const command of commands.build) {
    opts.onProgress?.({ phase: "start", kind: "build", command, index: plannedIndex, total: plannedTotal });
    const c = await runFloorCommand("build", command, opts.cwd, timeoutMs);
    opts.onProgress?.({
      phase: "done",
      kind: "build",
      command,
      index: plannedIndex,
      total: plannedTotal,
      ok: c.ok,
      exitCode: c.exitCode,
      elapsedMs: c.elapsedMs,
    });
    plannedIndex += 1;
    results.push({
      kind: "build",
      command,
      exitCode: c.exitCode,
      ok: c.ok,
      failingTests: [],
      formats: [],
      ...(c.ok ? {} : { failureSignature: buildFailureSignature(c.outputTail), errorSet: c.errorSet ?? [] }),
    });
    if (!c.ok) {
      buildOk = false;
      // A red build makes the test tier meaningless — record it and stop.
      break;
    }
  }

  if (buildOk) {
    for (const command of commands.test) {
      opts.onProgress?.({ phase: "start", kind: "test", command, index: plannedIndex, total: plannedTotal });
      const c = await runFloorCommand("test", command, opts.cwd, timeoutMs);
      opts.onProgress?.({
        phase: "done",
        kind: "test",
        command,
        index: plannedIndex,
        total: plannedTotal,
        ok: c.ok,
        exitCode: c.exitCode,
        elapsedMs: c.elapsedMs,
      });
      plannedIndex += 1;
      const ids = c.failingTests ?? [];
      for (const id of ids) failingTests.add(id);
      // A failing test command we cannot attribute poisons the baseline: it
      // would otherwise excuse every future failure of that same command.
      if (!c.ok && ids.length === 0) unattributable = true;
      results.push({
        kind: "test",
        command,
        exitCode: c.exitCode,
        ok: c.ok,
        failingTests: ids,
        formats: c.formats ?? [],
        ...(c.ok ? {} : { failureSignature: buildFailureSignature(c.outputTail), errorSet: ids }),
      });
    }
  }

  const git = readGitIdentity(opts.cwd);
  const baseline: VerifyBaseline = {
    version: VERIFY_BASELINE_VERSION,
    runId: opts.runId,
    capturedAtUtc: new Date().toISOString(),
    cwd: opts.cwd,
    gitCommit: git.commit,
    gitBranch: git.branch,
    gitDirty: git.dirty,
    dirtyFiles: git.dirtyFiles ?? undefined,
    dirtyDiffHash: git.dirtyDiffHash,
    commands,
    buildOk,
    failingTests: [...failingTests].sort(),
    results,
    unattributable,
    // Measured BEFORE the write, so it is the cost of the commands themselves
    // and not of persisting the record. This is the number the verify stage's
    // budget is derived from — see `computeVerifyBudget` in sprint-runner.ts.
    elapsedMs: Date.now() - started,
  };

  // The AUTHORITATIVE copy goes first, outside the project tree. The in-tree
  // file is a readable copy; when the two disagree later, `loadFloorBaseline`
  // trusts this one and reports the other. See verify-baseline.ts's header for
  // the measured clobber this ordering answers.
  const witnessDestination = resolveWitnessPath(opts.witnessPath, opts.runId);
  let witnessWritten: string | null = null;
  if (witnessDestination) {
    try {
      await writeVerifyBaseline(witnessDestination, baseline);
      witnessWritten = witnessDestination;
    } catch (err) {
      // Fail-open to in-tree-only rather than aborting the run: an unwritable
      // CLI home must not stop a sprint. The guarantee degrades to what shipped
      // before the witness existed, and `loadFloorBaseline` says so in the
      // verdict message ("Source: the copy inside the working tree…").
      logger.error(
        "orchestrator",
        `[verify-floor] captureVerifyFloorBaseline: could not write the out-of-tree baseline witness at ${witnessDestination}: ${err instanceof Error ? err.message : String(err)} — this run's floor will trust the in-tree copy, which anything the run does could overwrite`,
        { operation: "captureVerifyFloorBaseline", cwd: opts.cwd, runId: opts.runId },
      );
    }
  }

  try {
    await writeVerifyBaseline(destination, baseline);
  } catch (err) {
    logger.error(
      "orchestrator",
      `[verify-floor] captureVerifyFloorBaseline: write failed for ${destination}: ${err instanceof Error ? err.message : String(err)}`,
      { operation: "captureVerifyFloorBaseline", cwd: opts.cwd, runId: opts.runId },
    );
    throw err;
  }

  logger.info(
    "orchestrator",
    `[verify-floor] baseline captured for run ${opts.runId}: buildOk=${buildOk}, ${baseline.failingTests.length} pre-existing test failure(s), unattributable=${unattributable}`,
    {
      operation: "captureVerifyFloorBaseline",
      path: destination,
      witnessPath: witnessWritten,
      elapsedMs: Date.now() - started,
    },
  );

  return { baseline, path: destination, witnessPath: witnessWritten, elapsedMs: Date.now() - started };
}

/**
 * Read back THIS RUN'S measured cost of one build+test pass, in ms.
 *
 * The number `captureVerifyFloorBaseline` recorded at run start, read by the
 * sprint loop to size the verify stage's watchdog (see `computeVerifyBudget` in
 * sprint-runner.ts). Returns null whenever no usable measurement exists.
 *
 * WHY THIS IS NOT `loadFloorBaseline`. That loader answers a different question
 * — "may this record excuse a failing test?" — and is deliberately strict about
 * it: it rejects on `commands-changed`, `different-branch` and
 * `baseline-unattributable` (`baselineRejectReason` in verify-baseline.ts), and
 * it re-derives the command set from disk to do so. Every one of those
 * rejections is correct for authorising a failure and wrong for sizing a clock:
 * a run that switched branch mid-flight, or whose baseline could not attribute
 * its own failures, still measured how long this project takes to build and
 * test. Using the strict loader here would silently drop the budget back to the
 * floor for reasons that say nothing about duration.
 *
 * So the checks here are exactly the two that bear on whether the NUMBER means
 * what we think: the record must be a version this code understands, and it must
 * belong to the run asking (another run's tree is a different amount of code).
 *
 * Never throws — a missing baseline is an ordinary state (the capture is skipped
 * when the floor is disabled) and the caller falls back to the floor budget.
 * Unexpected failures are logged per the No Silent Catch rule.
 *
 * Reads the out-of-tree WITNESS first when a run id is known. The measured
 * clobber landed here too and nobody noticed: the foreign `verify.mjs` report
 * carried the right `version` and the right `runId`, so both checks below passed,
 * and only the absent `elapsedMs` returned null — silently dropping the verify
 * stage's watchdog back to the floor for a repository whose real build+test pass
 * had been measured.
 */
export async function readBaselineVerifyCostMs(baselinePath: string, runId?: string): Promise<number | null> {
  const witnessPath = runId ? floorBaselineWitnessPath(runId) : null;
  const ms = witnessPath ? await readElapsedFrom(witnessPath, runId, { quiet: true }) : null;
  if (ms !== null) return ms;
  return await readElapsedFrom(baselinePath, runId, { quiet: false });
}

async function readElapsedFrom(
  baselinePath: string,
  runId: string | undefined,
  opts: { quiet: boolean },
): Promise<number | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(baselinePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // ENOENT is the normal "no baseline was captured for this run" case. `quiet`
    // is the witness probe, whose miss is likewise ordinary (a record from before
    // the witness existed) and whose failure the in-tree attempt below reports.
    if (code !== "ENOENT" && !opts.quiet) {
      logger.warn("orchestrator", `[verify-floor] readBaselineVerifyCostMs: read failed for ${baselinePath}`, {
        operation: "readBaselineVerifyCostMs",
        path: baselinePath,
        code,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return null;
  }

  let parsed: VerifyBaseline;
  try {
    parsed = JSON.parse(raw) as VerifyBaseline;
  } catch (err) {
    if (!opts.quiet) {
      logger.warn("orchestrator", `[verify-floor] readBaselineVerifyCostMs: JSON parse failed for ${baselinePath}`, {
        operation: "readBaselineVerifyCostMs",
        path: baselinePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return null;
  }

  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.version !== VERIFY_BASELINE_VERSION) return null;
  if (runId && parsed.runId !== runId) return null;

  const ms = parsed.elapsedMs;
  // Absence means "not measured", never zero — a 0 would derive a 0 budget.
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : null;
}
