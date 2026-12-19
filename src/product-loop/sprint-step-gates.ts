/**
 * src/product-loop/sprint-step-gates.ts
 *
 * runSprint's post-verify gates: Tier-3 self-verify, the F5 goal-contradiction gate,
 * and P3.3 repeated-failure tracking.
 * Moved verbatim out of runSprint (phase 2, docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md).
 * Never imports ./sprint-runner.js.
 */

import { resolveLeaderModel } from "../council/leader.js";
import type { StreamChunk } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { idealTrace } from "./ideal-trace.js";
import type { SprintEnv, SprintState } from "./sprint-state.js";
import type { PlanStageResult } from "./sprint-step-plan.js";
import { recordVerifyFailureAndMaybePush } from "./verify-failure-tracking.js";

/**
 * The gates after Step 5. Each may downgrade `state.verifyVerdict` and append its
 * reason to `state.verifyResult.error`; none throws.
 */
export async function* runSprintGates(
  env: SprintEnv,
  state: SprintState,
  productLlm: PlanStageResult["productLlm"],
): AsyncGenerator<StreamChunk, void, unknown> {
  const { sprintN, ctx, productSpec, cwd } = env;
  // Tier 3 — self-verify gate. Only fires when recipe PASSED and the sprint
  // touched UI / harness watched surfaces. Failure downgrades the sprint verdict
  // to FAIL so the loop iterates again with feedback.
  // Default ON in local dev; OFF in CI, and opt out with
  // MUONROI_SPRINT_SELF_VERIFY=0 (see isEnabled() in sprint-self-verify.ts:66).
  if (state.verifyVerdict === "PASS") {
    try {
      const { runSprintSelfVerify } = await import("./sprint-self-verify.js");
      const sv = await runSprintSelfVerify({
        repoRoot: cwd,
        baseRef: "HEAD~1",
      });
      if (sv.ran && sv.verdict === "fail") {
        state.verifyVerdict = "FAIL";
        const tail = sv.detail ? `\n\n[self-verify] ${sv.detail}` : "";
        state.verifyResult.error = (state.verifyResult.error ?? "") + tail;
        yield {
          type: "content",
          content: `\n> [self-verify] Sprint ${sprintN} verdict downgraded to FAIL by Tier 1 self-QA (${sv.elapsedMs}ms).\n`,
        };
      } else if (sv.ran && sv.verdict === "pass") {
        yield {
          type: "content",
          content: `\n> [self-verify] Tier 1 PASS (${sv.elapsedMs}ms) — UI/harness regressions checked.\n`,
        };
      }
    } catch (err) {
      // Self-verify is ADDITIVE (Tier 1 heuristic UI/harness QA), so a wiring or
      // spawn failure here does not invalidate the deterministic floor that
      // already ran above — the verdict is left standing. But it must not vanish:
      // the previous bare `catch {}` violated the No Silent Catch rule and made
      // "self-verify found nothing" and "self-verify never ran" indistinguishable
      // in the transcript.
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[sprint-runner] self-verify failed to run (sprint ${sprintN}, run ${ctx.runId}): ${message}`, {
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
      state.verifyResult.error = `${state.verifyResult.error ?? ""}\n\n[self-verify] did not run: ${message}`;
      yield {
        type: "content",
        content: `\n> [self-verify] Tier 1 self-QA did not run for sprint ${sprintN}: ${message}\n`,
      };
    }
  }

  // ── F5 — the goal-contradiction gate ─────────────────────────────────────
  // Every gate above this line asks "did it work?" — the sub-agent's narration,
  // the project's own exit codes, the UI self-QA. None of them asks "does this
  // serve what was asked for?", which is why two independent runs (the full
  // loop, and a single sub-agent with no council, no sprints and no floor) both
  // committed a change that builds, tests green, and cannot do the one thing the
  // user asked for. See goal-contradiction-gate.ts for the measured artefact.
  //
  // It FAILS THE SPRINT rather than warning, deliberately. The warning was
  // already tried on this exact run: the leader's "2 of 5 criteria still unmet"
  // closing verdict was a warning, and the loop walked past it 23 seconds later.
  // Failing the sprint is the loop's OWN feedback channel — the same one the
  // verify floor and self-verify use — so a fire costs one iteration and carries
  // the contradiction text into the next sprint's focus via `verifyResult.error`,
  // instead of costing the 98 minutes run 1 spent building on top of the defect.
  //
  // It runs on EVERY sprint, not only before ship, for two measured reasons:
  // the loop-less run had exactly one unit of work and no ship stage at all, so
  // a ship-only gate would have had nothing to inspect; and in the looped run
  // two further sprints were planned on top of the broken change. The gate
  // belongs at the smallest unit of completed work.
  if (state.verifyVerdict === "PASS") {
    // The judge's identity, declared out here so the catch below can still name
    // it in the record it writes when the gate never got as far as running —
    // but RESOLVED inside the try, because model resolution is itself allowed to
    // throw (the zero-hardcode rule forbids a fallback string), and moving that
    // call outside the guard would turn a resolution failure into a dead sprint.
    let goalJudgeModelId = "";
    try {
      goalJudgeModelId = resolveLeaderModel(ctx.sessionModelId);
      const { runGoalContradictionGate, toGoalGateRecord, writeGoalGateRecord } = await import(
        "./goal-contradiction-gate.js"
      );
      const goalGate = await runGoalContradictionGate({
        // The user's literal text, never a restatement of it — the whole defect
        // is a run that satisfied its own paraphrase. `productSpec.mvp` is what
        // the loop already treats as this run's success criteria (index.ts:1160).
        goal: { idea: ctx.idea, successCriteria: productSpec.mvp },
        cwd,
        llm: productLlm,
        // Decision-grade judgement: pinned to the leader, never downshifted, and
        // deliberately NOT overridable by MUONROI_IDEAL_REVIEW_MODEL the way the
        // plan-adherence reviewer is. See SUB_TASK_TIER in src/council/leader.ts:
        // a wrong answer here either ships the defect or costs a sprint, which is
        // exactly the class of call that table pins to the leader.
        modelId: goalJudgeModelId,
        // The run writes its own artifacts under flowDir. Measured on a live
        // run, 49 of the 57 untracked files in the judged repository were that
        // paperwork — including, now, this gate's own verdict. Feeding a judge
        // its previous answer as "the change that was made" is not a check.
        excludeDir: ctx.flowDir,
        // The sprint's change is what it COMMITTED plus what it left pending —
        // never whichever half happens to be non-empty. Measured on run
        // muc2joffe506 sprint 2: four stray `.db` files in the working tree hid
        // four commits of real work, and the gate reported the sprint aligned on
        // 1,103 characters of leftover test databases. `null` here is honest
        // (no baseline for this run) and degrades to the gate's bounded commit
        // range, not to the `HEAD~1` window that missed three of those four.
        sinceCommit: state.goalGateBaseCommit ?? undefined,
      });
      idealTrace("sprint.goal-gate.after", {
        runId: ctx.runId,
        sprintN,
        fired: goalGate.fired,
        source: goalGate.source,
        contradictions: goalGate.contradictions.length,
      });
      // EVERY outcome is recorded, including the ones that change nothing.
      // idealTrace above is a no-op unless MUONROI_IDEAL_TRACE is set and the
      // TUI eats stderr, so before this the only trace of a verdict was a
      // transcript chunk nothing persists — a live run's gate decision could
      // not be found afterwards in the DB, the debug log, or the run artifacts.
      await writeGoalGateRecord(
        ctx.flowDir,
        toGoalGateRecord(goalGate, { runId: ctx.runId, sprintN, modelId: goalJudgeModelId }),
      );
      if (goalGate.fired) {
        state.verifyVerdict = "FAIL";
        state.verifyResult.error = `${state.verifyResult.error ?? ""}\n\n[goal-gate] ${goalGate.detail}`;
        yield {
          type: "content",
          content:
            `\n> [goal-gate] Sprint ${sprintN} verdict downgraded to FAIL — the change works against the stated goal ` +
            `(${goalGate.source}).\n${goalGate.detail}\n`,
        };
      } else if (goalGate.source === "aligned") {
        yield {
          type: "content",
          content: `\n> [goal-gate] The change serves the stated goal (judged on the ${goalGate.diffOrigin} diff).\n`,
        };
      } else if (goalGate.source !== "disabled") {
        // Fail-open paths are ANNOUNCED. "the gate found nothing" and "the gate
        // never ran" must never look the same in the transcript.
        yield {
          type: "content",
          content: `\n> [goal-gate] Sprint ${sprintN} was NOT checked against the goal (${goalGate.source}): ${goalGate.detail}\n`,
        };
      }
    } catch (err) {
      // Wiring/infrastructure failure. The deterministic floor above already
      // ran, so the verdict stands — but per No Silent Catch this is logged and
      // surfaced, never swallowed.
      const message = err instanceof Error ? err.message : String(err);
      logger.error("orchestrator", `[sprint-runner] goal-contradiction gate failed to run (sprint ${sprintN})`, {
        runId: ctx.runId,
        sprintN,
        error: message,
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
      // The gate never produced an outcome, so nothing above recorded one — and
      // "the gate could not run" is precisely the state an auditor must not have
      // to infer. A second failure here (the module itself is what threw) still
      // must not derail the sprint, so the write is guarded on its own.
      try {
        const { toGoalGateRecord, writeGoalGateRecord } = await import("./goal-contradiction-gate.js");
        await writeGoalGateRecord(
          ctx.flowDir,
          toGoalGateRecord(
            { fired: false, source: "gate-error", detail: message, contradictions: [] },
            { runId: ctx.runId, sprintN, modelId: goalJudgeModelId },
          ),
        );
      } catch (recordErr) {
        logger.error("orchestrator", `[sprint-runner] could not record the goal gate's failure (sprint ${sprintN})`, {
          runId: ctx.runId,
          sprintN,
          error: recordErr instanceof Error ? recordErr.message : String(recordErr),
          stack: recordErr instanceof Error ? recordErr.stack?.split("\n").slice(0, 3) : undefined,
        });
      }
      yield {
        type: "content",
        content: `\n> [goal-gate] Sprint ${sprintN} was NOT checked against the goal: ${message}\n`,
      };
    }
  } else {
    // The gate did not run because the whole block above is gated on PASS. That
    // is a SKIP, and a skip must leave an artefact: the gate's own principle is
    // that "found nothing" and "never ran" must never look alike, and this is
    // the arm where nothing was written at all. MEASURED: across four real runs
    // of one task verify never once reached PASS, so this branch was every
    // sprint of every run — the gate has never executed in production, and that
    // had to be inferred from `<N>-outcome.json` rather than read off a record.
    //
    // Same writer, same shape, no second format. `modelId` is empty because no
    // judge was ever chosen: resolving one here would spend a call (and can
    // throw) to fill in a field describing work that did not happen.
    try {
      const { toGoalGateRecord, writeGoalGateRecord } = await import("./goal-contradiction-gate.js");
      await writeGoalGateRecord(
        ctx.flowDir,
        toGoalGateRecord(
          {
            fired: false,
            source: "verdict-not-pass",
            detail: `goal gate skipped — the verify verdict was ${state.verifyVerdict}, and the gate only runs on PASS`,
            contradictions: [],
          },
          { runId: ctx.runId, sprintN, modelId: "", verifyVerdict: state.verifyVerdict },
        ),
      );
    } catch (err) {
      // A lost audit trail must not take down the sprint it describes.
      logger.error("orchestrator", `[sprint-runner] could not record the skipped goal gate (sprint ${sprintN})`, {
        runId: ctx.runId,
        sprintN,
        verifyVerdict: state.verifyVerdict,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
    }
    yield {
      type: "content",
      content: `\n> [goal-gate] Sprint ${sprintN} was NOT checked against the goal — verify verdict was ${state.verifyVerdict}, not PASS.\n`,
    };
  }

  // P3.3: Track repeating failures; push to EE judge-worker when count hits 3.
  if (state.verifyVerdict === "FAIL" || state.verifyVerdict === "ERROR") {
    const errorMessage = state.verifyResult.error?.trim()
      ? state.verifyResult.error
      : (state.verifyResult.output ?? "");
    const verifyCommand = (state.recipeFromVerify as { command?: string } | null)?.command ?? "unknown";
    // fileTouched: sprint-runner has no fine-grained file context at this depth;
    // use "unknown" as a stable fallback so the signature still incorporates the
    // verify command and error message for deduplication.
    await recordVerifyFailureAndMaybePush({
      flowDir: ctx.flowDir,
      runId: ctx.runId,
      cwd,
      errorMessage,
      verifyCommand,
      fileTouched: "unknown",
      sessionId: ctx.sessionId,
    }).catch(() => {
      /* failure tracking must not derail the sprint */
    });
  }
}
