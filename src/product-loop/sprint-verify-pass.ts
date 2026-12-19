/**
 * src/product-loop/sprint-verify-pass.ts
 *
 * One verify+floor pass of a sprint (Step 5): the verify sub-agent, the deterministic
 * floor, the project-registration check, and the disk-derived test commands. The
 * sprint's first verification and every verify-fix re-verify round run through
 * runVerifyAndFloorPass; the fix loop's cheap re-check runs runDeterministicFloorOnly.
 * Moved verbatim out of runSprint (phase 2, docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md).
 * Never imports ./sprint-runner.js.
 */

import { readFile } from "node:fs/promises";
import { phaseDone, phaseStart } from "../council/phase-events.js";
import type { StreamChunk, ToolResult, VerifyRecipe } from "../types/index.js";
import { logger } from "../utils/logger.js";
import type { VerifyAgentLike } from "../verify/orchestrator.js";
import { emitSprintStage, type SprintEnv, type SprintState } from "./sprint-state.js";
import { runVerifyWithWatchdog } from "./sprint-verify-stage.js";
import { mergeDerivedTestCommands } from "./test-command-signal.js";
import type { FloorDelta } from "./verify-baseline.js";
import type { VerifyPassOutcome } from "./verify-fix-loop.js";
import type { FloorCheck } from "./verify-floor.js";
import { parseVerifyResult, VERIFY_PASS_MARKER } from "./verify-result.js";

/**
 * What one verify+floor pass reads from its sprint: the step's identity plus the
 * verify agent and recipe Step 2 resolved. Built once per sprint by Step 5.
 */
export interface VerifyPassEnv extends Pick<SprintEnv, "sprintN" | "ctx" | "cwd"> {
  verifyAgent: VerifyAgentLike;
  verifyRecipe: VerifyRecipe | null;
}

/**
 * D2 — the deterministic floor ALONE (`runVerifyFloor`), with no verify
 * sub-agent call. Factored out of `runVerifyAndFloorPass` so its full pass
 * (below) and the cheap verify-fix re-check (`runFloorRecheck`, wired into
 * `runVerifyFixLoop` further down) share ONE floor invocation — the same
 * `cwd`/`runId`/`baselinePath` call site, never a duplicated copy. May
 * throw (same as `runVerifyFloor` itself); each caller applies its own
 * handling for that — the full pass downgrades a claimed PASS to ERROR
 * (unchanged, see the try/catch below), the cheap re-check treats a throw
 * as inconclusive and falls back to a full pass.
 */
export async function runDeterministicFloorOnly(
  env: Pick<SprintEnv, "ctx" | "cwd">,
): Promise<import("./verify-floor.js").VerifyFloorResult> {
  const { ctx, cwd } = env;
  const { runVerifyFloor } = await import("./verify-floor.js");
  const { verifyBaselinePath } = await import("./verify-baseline.js");
  return runVerifyFloor({
    cwd,
    runId: ctx.runId,
    baselinePath: verifyBaselinePath(ctx.flowDir, ctx.runId),
  });
}

/**
 * S4 — the verify-agent + deterministic-floor pass, extracted into ONE
 * reusable routine so a verify-fix re-verify round (below) runs through the
 * EXACT same code path as the sprint's first verification — never a forked
 * copy that could silently drift out of sync. `roundLabel` only affects
 * phase-id/label/event text; the logic inside is identical on every call.
 */
export async function* runVerifyAndFloorPass(
  passEnv: VerifyPassEnv,
  state: SprintState,
  roundLabel: string,
): AsyncGenerator<StreamChunk, VerifyPassOutcome, unknown> {
  const { sprintN, ctx, cwd, verifyAgent, verifyRecipe } = passEnv;
  const roundSuffix = roundLabel ? ` (${roundLabel})` : "";
  const verifyPhaseId = `sprint-${sprintN}-verification${roundLabel ? `-${roundLabel}` : ""}`;
  const verifyStartedAt = Date.now();
  yield phaseStart({
    phaseId: verifyPhaseId,
    kind: "sprint_stage",
    label: `Sprint ${sprintN} — Verification${roundSuffix}`,
    detail: "Running verify recipe",
    startedAt: verifyStartedAt,
  });
  // 2.5c — verification stage entry
  emitSprintStage(ctx, sprintN, "verification");
  // A — "Skip verify" recovery option: the user chose to bypass a broken verify
  // stage (e.g. shuru sandbox unavailable on Windows that hangs the watchdog
  // every sprint). Treat verify as a PASS with an explicit synthetic output so
  // the done-gate is not blocked, and log loudly so the bypass is auditable.
  // The env var is set by the recovery-card handler and reset on the next fresh
  // `/ideal "<idea>"` start, so a new run re-enables verification.
  const skipVerify = process.env.MUONROI_SPRINT_SKIP_VERIFY === "1";
  let verifyResult: ToolResult;
  if (skipVerify) {
    console.error(
      `[sprint-runner] MUONROI_SPRINT_SKIP_VERIFY=1 — verify stage bypassed (sprint ${sprintN}, run ${ctx.runId})`,
    );
    verifyResult = {
      success: true,
      // Include the canonical PASS marker so parseVerifyResult → PASS (the user
      // explicitly opted to treat verify as satisfied for this recovery).
      output: `${VERIFY_PASS_MARKER}\nverify skipped by user recovery choice (MUONROI_SPRINT_SKIP_VERIFY=1)`,
    };
    yield {
      type: "content",
      content: `\n> [skip-verify] Verify stage bypassed for sprint ${sprintN} (user recovery choice).\n`,
    };
  } else {
    // `flowDir` is how the watchdog reaches THIS run's measured build+test cost
    // (`verify-baseline.json`, written by captureVerifyFloorBaseline before any
    // sprint ran) and sizes itself to the project instead of to a constant.
    verifyResult = await runVerifyWithWatchdog(verifyAgent, ctx.runId, sprintN, { flowDir: ctx.flowDir });
  }
  yield phaseDone({
    phaseId: verifyPhaseId,
    kind: "sprint_stage",
    label: `Sprint ${sprintN} — Verification${roundSuffix}`,
    startedAt: verifyStartedAt,
  });
  let verifyVerdict = parseVerifyResult(verifyResult);
  // `let`, not `const`: the deterministic floor below MEASURES coverage from the
  // project's own test output, and that measurement replaces whatever number the
  // verify sub-agent asserted here (see the merge after applyVerifyFloor).
  let recipeFromVerify =
    (verifyResult as ToolResult & { verifyRecipe?: VerifyRecipe | null }).verifyRecipe ?? verifyRecipe;

  // ── Deterministic verify FLOOR ───────────────────────────────────────────
  // Everything above this line is the verify sub-agent's OPINION: the verdict
  // came from `parseVerifyResult`, which passes as soon as the model's narration
  // contains `VERIFY_PASS`. No exit code was involved, so a sprint could commit
  // code that does not compile and still be scored PASS.
  //
  // The floor runs the project's own build/typecheck and test commands —
  // discovered from the working tree, never from the model's recipe (see
  // verify-floor.ts) — and its exit codes are authoritative in BOTH directions.
  //
  // The gate used to be `verifyVerdict === "PASS"`, so the floor could veto but
  // never admit: a sprint whose sub-agent emitted no verdict marker at all was
  // scored UNKNOWN and the floor never ran. Measured, run `mttwpmu8ee5b`: a
  // baseline costing 53s of real build+test work was captured and then never
  // read, both sprints ended `engineering_floor` / score 0, and the run shipped
  // nothing. It was then widened to `PASS || UNKNOWN` — and `FAIL`/`ERROR` were
  // left out, which left the floor running only when the narration was
  // OPTIMISTIC. A pessimistic narration was accepted with no measurement at all.
  //
  // ## Why the floor now runs on EVERY verdict
  //
  // Measured, run `muc2joffe506` sprint 1: the verify sub-agent's own narration
  // reported "Build ✓, Tests 12/12 ✓, Lint 0 errors ✓, `npm run verify` ✓" and
  // ended `VERIFY_FAIL` because the host's Docker daemon was down (the
  // `docker-desktop` WSL distro was Stopped) so its Phase 3 app-start could not
  // run. `sprints/1-verify.md` carries NOT ONE floor line — no `- [build]`, no
  // `- [test]`, no `Rule applied` — and `sprints/1-outcome.json` records
  // `{"verify":"FAIL","failedCondition":"engineering_floor","reason":"verify_FAIL"}`.
  // The build and the test suite demonstrably passed and the record preserves no
  // measured evidence of it. `sprints/1-verify-fix.json` shows the cost of that
  // blindness: `failureKeyBefore: "verify_verdict:FAIL:"` — the fix loop had no
  // floor evidence to aim at and burned a 600s round.
  //
  // ## What the measurement is allowed to MEAN
  //
  // Running the floor is NOT the same as letting it adjudicate. `applyVerifyFloor`
  // already draws that line and this call site does not redraw it: `UNKNOWN` is the
  // ABSENCE of a claim so exit codes may supply the verdict the model did not,
  // while `FAIL`/`ERROR` are POSITIVE claims the floor's command set cannot
  // disprove — the sub-agent may have failed on something the floor never
  // executes, which is exactly the Phase 3 app start above. So a green floor on a
  // model FAIL is RECORDED, never an upgrade. The measurement's value here is
  // evidentiary, not adjudicative: it lands in `sprints/<n>-verify.md`, it feeds
  // `deriveNextAction` (which can then say the code-level gates are green and name
  // the environment fact instead of "verify_FAIL"), and it reaches the verify-fix
  // loop, whose rounds previously overwrote real floor evidence with `undefined`.
  let floorDelta: FloorDelta | undefined;
  let floorChecks: FloorCheck[] | undefined;
  let floorMustFixNoteLocal: string | undefined;
  /**
   * The floor's own formatted record for this pass (`- [build] … → OK (Nms)`,
   * `Rule applied: …`), persisted verbatim into `sprints/<n>-verify.md`.
   *
   * It is deliberately NOT written to `verifyResult.error`: `parseVerifyResult`
   * maps ANY non-empty `error` to ERROR, so routing the floor's measurement
   * through that field would rewrite the verdict one line later (the same trap
   * the upgrade branch below documents). A separate channel keeps the record and
   * the verdict independent, which is the whole point — the measurement must
   * exist for every sprint without deciding any of them.
   */
  let floorDetailLocal: string | undefined;
  /**
   * The DISK-DERIVED test commands this pass resolved, or undefined when the
   * floor resolved none (a floor that threw resolved nothing this caller can
   * see). Consumed once, at the return — see `foldDerivedTestCommandsIntoRecipe`.
   */
  let floorTestCommands: string[] | undefined;
  // S6 — set inside the project-registration check below; carried into the
  // returned VerifyPassOutcome so the verify-fix loop can trigger on it even
  // when the floor (above) passed.
  let structureCheckResult: import("./project-registration-check.js").ProjectRegistrationCheckResult | undefined;
  {
    const verdictBeforeFloor = verifyVerdict;
    try {
      const { applyVerifyFloor } = await import("./verify-floor.js");
      // Thread the run identity so the floor can compare against THIS run's
      // baseline instead of against zero. Without it the floor stays in
      // ABSOLUTE mode and fails any repo that already had a failing test —
      // measured: run mttwpmu8ee5b scored 0.00 on both sprints because 31
      // infra-dependent tests (PostgreSql/SqlServer/Kafka) fail for want of a
      // database, none of them related to what the run was writing.
      const { describeBuildMustFix } = await import("./verify-baseline.js");
      // D2 — reuses `runDeterministicFloorOnly` so this full pass and the
      // verify-fix loop's cheap re-check run through the SAME floor call.
      const floor = await runDeterministicFloorOnly(passEnv);
      const applied = applyVerifyFloor(verifyVerdict, floor);
      verifyVerdict = applied.verdict;
      floorDelta = floor.delta;
      floorChecks = floor.checks;
      // Recorded on EVERY path, including the model-FAIL one this block used to
      // skip — that is the half of run muc2joffe506 sprint 1 the artifact lost.
      floorDetailLocal = floor.detail;
      // A MEASUREMENT BEATS AN ASSERTION. `recipeFromVerify.coverage` is
      // otherwise a number the verify sub-agent typed into its own recipe JSON
      // (`normalizeVerifyRecipe`), which is the only thing the done-gate's
      // coverage condition has ever had to read. The floor just ran the
      // project's OWN test commands and parsed their real output, so when it
      // produced a figure that figure wins here, stamped `"measured"` so the
      // sprint's recipe says which it is. When it measured nothing the recipe is
      // left exactly as it was — overwriting an asserted number with null would
      // discard information, and null is not "zero" anyway.
      if (floor.measuredCoverage !== null && recipeFromVerify) {
        recipeFromVerify = {
          ...recipeFromVerify,
          coverage: floor.measuredCoverage,
          coverageSource: "measured",
        };
      }
      // The disk-derived set THIS pass resolved, reused below instead of
      // probing again — see `foldDerivedTestCommandsIntoRecipe`. Read
      // defensively although the field is required on `VerifyFloorResult`:
      // this whole block's catch downgrades a claimed PASS to ERROR, so a read
      // that exists only to feed a REASON STRING must not be able to fail the
      // sprint. Absent → the fold re-derives the set itself.
      floorTestCommands = floor.commandsDiscovered?.test;
      // S5 — a build break the floor could not honestly call pre-existing
      // (run-introduced or unattributable) must reach the next sprint as a
      // must-fix item, the same way S3b carries unfinished tasks.
      if (floor.delta) {
        const mustFix = describeBuildMustFix(floor.delta);
        if (mustFix) floorMustFixNoteLocal = mustFix;
      }
      if (applied.downgraded) {
        verifyResult.error = `${verifyResult.error ?? ""}\n\n[verify-floor] ${floor.detail}`;
        yield {
          type: "content",
          content: `\n> [verify-floor] Sprint ${sprintN} verdict downgraded to FAIL — the project's own gates failed (${floor.elapsedMs}ms).\n`,
        };
      } else if (applied.upgraded) {
        // Deliberately NOT written to `verifyResult.error`: that field is the
        // next sprint's failure feedback, and `parseVerifyResult` maps ANY
        // non-empty error to ERROR — writing the floor's PASS note there would
        // undo the upgrade one line later. The adjudicated verdict reaches the
        // done-gate as `verifyVerdict` instead (see the evaluateDoneGate call).
        yield {
          type: "content",
          content: `\n> [verify-floor] Sprint ${sprintN} verdict upgraded ${verdictBeforeFloor} → PASS — the verify agent emitted no verdict, but the project's own gates passed (${floor.checks.length} command(s), ${floor.elapsedMs}ms).\n`,
        };
      } else if (floor.verdict === "pass" && (verdictBeforeFloor === "FAIL" || verdictBeforeFloor === "ERROR")) {
        // The one combination this block could not previously reach, and the one
        // whose wording matters most: the measurement is green and the verdict
        // stays red. Saying "Deterministic gates PASSED" alone here would read as
        // a contradiction of the sprint's own FAIL, so the line states both halves
        // and why the floor is not entitled to lift the model's claim — the same
        // reasoning `applyVerifyFloor` documents, restated where a human reads it.
        yield {
          type: "content",
          content: `\n> [verify-floor] Sprint ${sprintN}: the project's own gates PASSED (${floor.checks.length} command(s), ${floor.elapsedMs}ms) — RECORDED, not an upgrade. The verify stage reported ${verdictBeforeFloor} on something the floor does not execute, and a green build does not disprove it.\n`,
        };
      } else if (floor.verdict === "pass") {
        yield {
          type: "content",
          content: `\n> [verify-floor] Deterministic gates PASSED (${floor.checks.length} command(s), ${floor.elapsedMs}ms).\n`,
        };
      } else {
        // "unavailable" — surfaced loudly so a verdict with no exit code behind it
        // is never mistaken for a verified one.
        yield {
          type: "content",
          content: `\n> [verify-floor] No deterministic evidence for sprint ${sprintN}: ${floor.detail}\n`,
        };
      }
    } catch (err) {
      // A floor that cannot run must not silently read as success. Downgrade to
      // ERROR so the sprint loop routes it as a failed verification instead of
      // shipping on an unverified claim, and log per the No Silent Catch rule.
      const message = err instanceof Error ? err.message : String(err);
      logger.error(
        "orchestrator",
        `[sprint-runner] verify floor threw (sprint ${sprintN}, run ${ctx.runId}): ${message}`,
        {
          operation: "runVerifyFloor",
          runId: ctx.runId,
          sprintN,
          stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
        },
      );
      // A floor that THREW while confirming a claimed PASS must not read as
      // success: that claim now rests on nothing. But a floor that threw on an
      // UNKNOWN verdict has changed nothing — it never had a claim to confirm,
      // and rewriting UNKNOWN → ERROR here would report the floor's own crash as
      // a verify-harness failure in this sprint's failure signatures.
      if (verdictBeforeFloor === "PASS") {
        verifyVerdict = "ERROR";
        verifyResult.error = `${verifyResult.error ?? ""}\n\n[verify-floor] floor could not run: ${message}`;
        yield {
          type: "content",
          content: `\n> [verify-floor] Sprint ${sprintN} verdict downgraded to ERROR — the deterministic floor could not run: ${message}\n`,
        };
      } else {
        yield {
          type: "content",
          content: `\n> [verify-floor] Sprint ${sprintN}: the deterministic floor could not run (${message}) — verdict left at ${verdictBeforeFloor}.\n`,
        };
      }
    }
  }

  // ── S6 — project registration check ──────────────────────────────────
  // Runs UNCONDITIONALLY — every path through this routine, not just
  // `verifyVerdict === "PASS" || "UNKNOWN"` and not gated on the floor
  // above. This was the acceptance-review's blocker #1: in run
  // `mu54vrme4c87` SPRINT 1 was itself a FAIL, which is exactly the case
  // this check exists for — a check nested inside the PASS/UNKNOWN branch
  // never ran for it. The check is a `git status`/`git diff` + a few file
  // reads (no build, no test), so paying for it on a FAIL/ERROR/skip-verify
  // pass costs nothing material, and skip-verify in particular is the ONE
  // path where NOTHING else validated the tree — the structural fact is
  // more worth knowing there, not less. It never rewrites `verifyVerdict`
  // or `floorDelta` (done-gate math and the floor's own pass/fail stay
  // exactly as computed above); it only adds a must-fix note the verify-fix
  // loop can act on, the same way `describeBuildMustFix` does for a
  // run-introduced build break.
  try {
    const { checkProjectRegistration, formatProjectRegistrationMustFix, hasProjectRegistrationViolations } =
      await import("./project-registration-check.js");
    const { verifyBaselinePath: baselinePathOf, floorBaselineWitnessPath } = await import("./verify-baseline.js");
    // Prefer the out-of-tree witness, for the same reason the floor does: the
    // in-tree copy sits in the working tree this very sprint just edited, and
    // has been observed overwritten by a project script (see verify-baseline.ts).
    const witnessPath = floorBaselineWitnessPath(ctx.runId);
    const baselinePath = baselinePathOf(ctx.flowDir, ctx.runId);
    let baselineRaw: string | null = null;
    if (witnessPath) {
      try {
        baselineRaw = await readFile(witnessPath, "utf8");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        // A witness miss is ordinary (older run, or capture skipped); the
        // in-tree read below reports whatever it finds.
        logger.debug(
          "orchestrator",
          `[project-registration] no baseline witness at ${witnessPath} (${code ?? "read error"}) — falling back to the in-tree copy`,
          { operation: "checkProjectRegistration", sprintN, runId: ctx.runId },
        );
      }
    }
    try {
      if (baselineRaw === null) baselineRaw = await readFile(baselinePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      baselineRaw = null;
      // ENOENT (no baseline captured yet, e.g. baseline capture disabled or
      // this is the very first pass before it was written) is the expected
      // steady-state case for a fair share of runs — logging it at error
      // level would be noise on every such sprint. Anything else (EACCES,
      // a transient FS error, …) is unexpected and gets logged.
      if (code === "ENOENT") {
        logger.debug(
          "orchestrator",
          `[project-registration] no baseline at ${baselinePath} — using git status fallback`,
          { operation: "checkProjectRegistration", sprintN, runId: ctx.runId },
        );
      } else {
        console.error(
          `[sprint-runner] could not read verify-baseline.json for structure check (sprint ${sprintN}, run ${ctx.runId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const parsedBaseline = baselineRaw
      ? ((): import("./verify-baseline.js").VerifyBaseline | null => {
          try {
            return JSON.parse(baselineRaw) as import("./verify-baseline.js").VerifyBaseline;
          } catch (err) {
            console.error(
              `[sprint-runner] verify-baseline.json parse failed for structure check (sprint ${sprintN}, run ${ctx.runId}): ${err instanceof Error ? err.message : String(err)}`,
            );
            return null;
          }
        })()
      : null;
    // The one recorded SHA in the run — see `goalGateBaseCommit`'s declaration.
    state.goalGateBaseCommit = parsedBaseline?.gitCommit ?? null;
    structureCheckResult = await checkProjectRegistration({ cwd, baseline: parsedBaseline });
    if (hasProjectRegistrationViolations(structureCheckResult)) {
      const structureMustFix = formatProjectRegistrationMustFix(structureCheckResult);
      if (structureMustFix) {
        floorMustFixNoteLocal = floorMustFixNoteLocal
          ? `${floorMustFixNoteLocal}\n${structureMustFix}`
          : structureMustFix;
      }
      yield {
        type: "content",
        content: `\n> [project-registration] Sprint ${sprintN}: a new project is not registered in its solution.\n${structureMustFix ?? ""}\n`,
      };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[sprint-runner] project-registration check failed (sprint ${sprintN}, run ${ctx.runId}): ${message}`,
      { stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined },
    );
  }

  // ── THE DISK BEATS AN OMISSION ───────────────────────────────────────────
  // The last thing every pass does, on EVERY path through it, for the same
  // reason a measurement beats an assertion above: `recipeFromVerify.testCommands`
  // is the value `verify-floor.ts:21-29` explicitly refuses to run its own gates
  // from ("a model that emitted `testCommands: []` would silently disarm its own
  // gate") — and it was the only thing the done-gate's `hasTests` condition had
  // to read. Measured, run muc2joffe506 (qa-platform sprint 1): the floor
  // executed a test command (`sprints/1-verify.md`) and `sprints/1-outcome.json`
  // still recorded `reason: "no_test_commands"`, because the recipe leaving here
  // carried an empty array.
  //
  // It is applied HERE rather than beside the coverage merge inside the floor
  // branch above for belt-and-braces: the branch now runs on every verdict, but
  // it is wrapped in a try/catch whose FAIL/ERROR path deliberately leaves the
  // verdict alone, so a floor that throws still reaches this line with nothing
  // resolved — and the unmerged recipe from such a pass would overwrite the
  // merged one (`cur = next` in verify-fix-loop.ts).
  recipeFromVerify = await foldDerivedTestCommandsIntoRecipe(passEnv, recipeFromVerify, floorTestCommands);

  return {
    verifyResult,
    verifyVerdict,
    recipeFromVerify,
    structureCheck: structureCheckResult,
    floorDelta,
    floorChecks,
    floorDetail: floorDetailLocal,
    floorMustFixNote: floorMustFixNoteLocal,
  };
}

/**
 * Union the run's disk-derived test commands into the recipe leaving a verify
 * pass, so the done-gate's engineering floor judges `hasTests` from the same
 * source the floor actually executes. The fold itself (and the argument for a
 * union rather than a replacement) lives in `test-command-signal.ts`.
 *
 * `alreadyResolved` is `VerifyFloorResult.commandsDiscovered.test` when the
 * floor ran — reused verbatim, so the happy path adds NO probe. When the floor
 * did not run (a model-reported FAIL/ERROR never reaches it) this resolves the
 * set with `resolveFloorCommands`, the SAME function, the same `cwd` and the
 * same bounds the floor would have used. Once per verify pass either way, never
 * per criterion and never per command.
 *
 * Never throws: `resolveFloorCommands` already degrades a failed probe to
 * `{build: [], test: []}` and logs it, and a recipe that gains nothing is
 * simply the recipe the model emitted.
 */
async function foldDerivedTestCommandsIntoRecipe(
  env: Pick<SprintEnv, "sprintN" | "ctx" | "cwd">,
  recipe: VerifyRecipe | null,
  alreadyResolved: string[] | undefined,
): Promise<VerifyRecipe | null> {
  const { sprintN, ctx, cwd } = env;
  if (!recipe) return null;
  let derived = alreadyResolved;
  if (!derived) {
    try {
      const { resolveFloorCommands } = await import("./verify-floor.js");
      derived = resolveFloorCommands(cwd).test;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(
        "orchestrator",
        `[sprint-runner] could not derive test commands for the done-gate (sprint ${sprintN}, run ${ctx.runId}): ${message}`,
        {
          operation: "foldDerivedTestCommandsIntoRecipe",
          runId: ctx.runId,
          sprintN,
          cwd,
          stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
        },
      );
      derived = [];
    }
  }
  return mergeDerivedTestCommands(recipe, derived);
}
