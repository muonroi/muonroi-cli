/**
 * src/product-loop/verify-floor-gate.ts
 *
 * Execute ONE verify-floor gate command as a child process and classify its
 * evidence: `spawn` with `shell: true` (awaited, never `spawnSync`), the total or
 * silence timeout, caller abort, the process-tree kill and post-kill grace, capped
 * capture, then no-tests / could-not-run / failing-test ids / error set / coverage
 * from the FULL output. Split out of `verify-floor.ts` (plan:
 * docs/superpowers/plans/2026-12-20-verify-floor-split.md).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { logger } from "../utils/logger.js";
import { killProcessTree } from "../utils/process-tree.js";
import { extractCoverageFromOutput } from "../verify/coverage-parsers.js";
import { parseFailingTestIds, type TestRunnerFormat } from "./test-failure-parse.js";
import { extractErrorSet } from "./verify-baseline.js";
import type { FloorCheck } from "./verify-floor-types.js";
import { detectGateCouldNotRun, detectNoTestsExecuted } from "./verify-result.js";

/** Cap captured output so a chatty runner cannot blow up the sprint feedback. */
const OUTPUT_TAIL_CHARS = 4000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/**
 * Grace between a timed-out gate's tree kill and settling without its `close`
 * event — same value and reason as `src/tools/bash.ts`: `close` needs every
 * inherited stdio handle closed, and one process escaping the kill must not
 * wedge the floor.
 */
const POST_KILL_SETTLE_MS = 2_000;

function tail(s: string): string {
  if (s.length <= OUTPUT_TAIL_CHARS) return s;
  return `…(truncated ${s.length - OUTPUT_TAIL_CHARS} chars)…\n${s.slice(-OUTPUT_TAIL_CHARS)}`;
}

/**
 * Execute one gate command and decide whether it produced PASSING EVIDENCE.
 *
 * `ok` is deliberately stricter than `exitCode === 0`: a test command that exits
 * 0 while executing zero tests has produced no evidence, and absence of evidence
 * is not evidence of correctness. That check reuses `detectNoTestsExecuted` from
 * `verify-result.ts` rather than restating its patterns here.
 *
 * WHAT `timeoutMs` MEASURES depends on the run. Normally it is total elapsed:
 * the command is killed once it has run that long, whatever it is doing. Inside
 * an `/ideal` run (user decision: no limits) it bounds SILENCE instead — the
 * timer is re-armed on every stdout/stderr chunk, so a build or test suite that
 * is still printing is never killed for taking too long, while one that has
 * printed nothing for the whole window still is. The liveness signal this needs
 * was already being collected by the `sink` handlers below; it simply took no
 * part in the decision. The number itself is unchanged in both modes, and so is
 * `MUONROI_SPRINT_FLOOR_TIMEOUT_MS`.
 */
export async function runFloorCommand(
  kind: "build" | "test",
  command: string,
  cwd: string,
  timeoutMs: number,
  /**
   * The project's ecosystem, used ONLY to pick a coverage grammar for a test
   * command's output. Optional: omitted, coverage is simply not measured, which
   * is a state the gates handle (see `FloorCheck.coverage`) — it never changes
   * the verdict.
   */
  ecosystem?: string,
  /**
   * Caller cancellation (e.g. a cancelled worker's `run_gate`). Abort tree-kills
   * the gate exactly like the timeout does and reports `spawnError: "aborted"`.
   * Optional: the floor itself never cancels a gate.
   */
  signal?: AbortSignal,
): Promise<FloorCheck> {
  const started = Date.now();
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  let timedOut = false;
  let spawnError: string | undefined;
  if (signal?.aborted) {
    return {
      kind,
      command,
      exitCode: null,
      ok: false,
      timedOut: false,
      spawnError: "aborted",
      outputTail: "",
      elapsedMs: 0,
    };
  }
  // Read the scope ONCE, synchronously: the child's `data` events fire from
  // listeners whose async context is not guaranteed to carry the run scope.
  const silenceMode = isIdealRunUnlimited();

  await new Promise<void>((resolveRun) => {
    let child: ChildProcess;
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        // The gate must never wait on a prompt; keep stdin closed.
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        // POSIX only: own process group, so the timeout's tree kill reaches the
        // real gate process and not just the `/bin/sh` wrapper (see the timer
        // below). win32 must not set it — `detached` there opens a new console;
        // `taskkill /T` walks the tree instead.
        detached: process.platform !== "win32",
      });
    } catch (err) {
      spawnError = err instanceof Error ? err.message : String(err);
      logger.error("orchestrator", `[verify-floor] spawn threw for ${kind} command "${command}" in ${cwd}`, {
        operation: "runFloorCommand",
        cwd,
        command,
        error: spawnError,
      });
      resolveRun();
      return;
    }

    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    let postKillTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (settled) return;
      spawnError = "aborted";
      clearTimeout(timer);
      killProcessTree(child, "SIGKILL", "verify-floor");
      postKillTimer = setTimeout(() => {
        if (settled) return;
        logger.warn(
          "orchestrator",
          `[verify-floor] aborted command "${command}" did not close its pipes ${POST_KILL_SETTLE_MS}ms after the tree kill — settling without it`,
          { operation: "runFloorCommand", cwd, command },
        );
        finish();
      }, POST_KILL_SETTLE_MS);
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (postKillTimer) clearTimeout(postKillTimer);
      signal?.removeEventListener("abort", onAbort);
      resolveRun();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const armTimer = (): void => {
      timer = setTimeout(() => {
        timedOut = true;
        // A TREE kill, not `child.kill()`. With `shell: true` the child is the
        // shell: on win32 always `cmd.exe /d /s /c <command>`, which never execs
        // its command, so `child.kill()` ended cmd.exe and left the real gate
        // (node / npm / dotnet) running AND holding the stdout/stderr pipes —
        // `close` then waited for the gate to finish on its own, i.e. the timeout
        // was not honoured at all. Measured on the windows-latest CI leg:
        // `verify-baseline-nonblocking.test.ts` asks for a 600 ms timeout on a
        // 10 s command and got 10.1 s (macOS: 0.66 s, because `/bin/sh` execs a
        // single command so the kill happened to land on it). The same leak hits
        // POSIX whenever the shell forks instead of exec'ing (`npm test` → sh →
        // node, a `;`/`&&` chain).
        killProcessTree(child, "SIGKILL", "verify-floor");
        // `close` needs every inherited stdio handle closed; a process that
        // escaped the kill would still wedge the floor, so settle after a grace.
        postKillTimer = setTimeout(() => {
          if (settled) return;
          logger.warn(
            "orchestrator",
            `[verify-floor] timed-out command "${command}" did not close its pipes ${POST_KILL_SETTLE_MS}ms after the tree kill — settling without it`,
            { operation: "runFloorCommand", cwd, command },
          );
          finish();
        }, POST_KILL_SETTLE_MS);
      }, timeoutMs);
    };
    armTimer();

    // Bound what we hold in memory, the way spawnSync's maxBuffer did — but
    // WITHOUT killing the run: a chatty-but-green build must not be scored as a
    // failure just because it printed a lot.
    let captured = 0;
    const sink = (which: "out" | "err") => (buf: Buffer | string) => {
      // Proof of life. Re-armed BEFORE the capture cap returns early, so a
      // command that has already filled the buffer is still recognised as alive.
      if (silenceMode && !settled && !timedOut && spawnError !== "aborted") {
        clearTimeout(timer);
        armTimer();
      }
      if (captured >= MAX_BUFFER_BYTES) return;
      const text = typeof buf === "string" ? buf : buf.toString("utf8");
      captured += text.length;
      if (which === "out") stdout += text;
      else stderr += text;
    };
    child.stdout?.on("data", sink("out"));
    child.stderr?.on("data", sink("err"));
    child.on("error", (err: Error) => {
      spawnError = err.message;
      finish();
    });
    child.on("close", (code: number | null) => {
      exitCode = code;
      finish();
    });
  });

  const combined = `${stdout}${stderr}`;
  const noTests = kind === "test" ? (detectNoTestsExecuted(combined) ?? undefined) : undefined;
  // Only meaningful for a command that FAILED: a green run's output cannot be
  // telling us the gate never started, and classifying a passing command would
  // be reading tea leaves.
  const failed = Boolean(spawnError) || timedOut || exitCode !== 0;
  const couldNotRun = failed ? (detectGateCouldNotRun(combined) ?? undefined) : undefined;
  const ok = !spawnError && !timedOut && exitCode === 0 && !noTests;
  // Parse the FULL output — `outputTail` below is truncated, and a truncated
  // failure list would make the clipped-away tests look newly-failing next run.
  const parsed = kind === "test" ? parseFailingTestIds(combined) : { ids: [], formats: [] as TestRunnerFormat[] };
  // Same reason: error identities are extracted from the FULL output, never the
  // truncated tail — a clipped-away error code would look "not present" and be
  // silently attributed away.
  const errorSet = kind === "build" ? extractErrorSet(combined) : undefined;
  // Same reason again — the FULL output, before `tail()`. A coverage summary is
  // printed LAST by every runner here, so on a chatty suite the tail is where it
  // would survive; but a suite that prints a lot AFTER it (coverlet's per-module
  // table, a threshold warning) would push it out, and a clipped-away summary
  // reads as "not measured", which silently un-measures a measured run.
  //
  // THE ONLY NON-MODEL SOURCE of this number. `extractCoverageFromOutput` has
  // existed, unit-tested, since the coverage field was introduced and had zero
  // production call sites — verified by repo-wide search at 97ff484e: the only
  // non-test references were the import and re-export in `src/verify/recipes.ts`
  // lines 5 and 7. Nothing measured coverage anywhere; the field was only ever a
  // number a model chose to type.
  let coverage: number | null = null;
  if (kind === "test" && ecosystem) {
    try {
      coverage = extractCoverageFromOutput(combined, ecosystem);
    } catch (err) {
      // A parser throwing must not fail the gate — coverage is not what the
      // floor adjudicates. Recorded as unmeasured, and never silently.
      logger.warn("orchestrator", `[verify-floor] coverage parse failed for "${command}" (ecosystem=${ecosystem})`, {
        operation: "runFloorCommand",
        cwd,
        command,
        ecosystem,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
      coverage = null;
    }
  }

  if (!ok) {
    const why = spawnError
      ? `spawn-error: ${spawnError}`
      : timedOut
        ? `timed out after ${timeoutMs}ms`
        : couldNotRun
          ? `could not run (${couldNotRun.kind}): ${couldNotRun.evidence}`
          : noTests
            ? `zero tests executed (${noTests.kind}): ${noTests.evidence}`
            : `exit ${String(exitCode)}`;
    logger.warn("orchestrator", `[verify-floor] ${kind} gate FAILED — "${command}" in ${cwd}: ${why}`, {
      operation: "runFloorCommand",
      cwd,
      command,
    });
  }

  return {
    kind,
    command,
    exitCode,
    ok,
    timedOut,
    spawnError,
    outputTail: tail(combined),
    elapsedMs: Date.now() - started,
    noTests,
    couldNotRun,
    failingTests: parsed.ids,
    formats: parsed.formats,
    errorSet,
    coverage,
  };
}
