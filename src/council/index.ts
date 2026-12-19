import { existsSync, rmSync, writeFileSync } from "node:fs";
import { judgeCouncilOutcome } from "../ee/judge.js";
import { recordCouncilOutcome } from "../ee/phase-outcome.js";
import { idealTrace } from "../product-loop/ideal-trace.js";
import { appendSystemMessage } from "../storage/index.js";
import { SessionStore } from "../storage/sessions.js";
import type { StreamChunk } from "../types/index.js";
import { advancePhase, setStateField } from "../workflow/workflow-engine.js";
import type { RunCouncilOptions } from "./council-run-setup.js";
import { createCouncilRunEnv, createCouncilRunState } from "./council-run-state.js";
import { runBriefStep } from "./council-step-brief.js";
import { runDebateStep } from "./council-step-debate.js";
import { runDebatePlanStep } from "./council-step-debate-plan.js";
import { runLaunchStep } from "./council-step-launch.js";
import { runPersistStep } from "./council-step-persist.js";
import { runPostDebateStep } from "./council-step-post-debate.js";
import { runRosterStep } from "./council-step-roster.js";
import { runSynthesisStep } from "./council-step-synthesis.js";
import { runPlanExecution } from "./plan-execution.js";
import type { CouncilLLM, PreflightResponder, QuestionResponder } from "./types.js";

export type { PostDebateAction, PostPlanCard, PostPlanCardInput } from "./council-post-debate.js";
export {
  buildNeutralPostCouncilContinuation,
  buildPostPlanCard,
  extractReadableSynthesis,
  pickPostDebateRecommendation,
  postDebateContinuation,
  resolvePostDebateDefaultIndex,
  resolveRunKind,
  summarizeCriteriaOutcome,
  synthesisIsImplementation,
} from "./council-post-debate.js";
export type { RunCouncilOptions } from "./council-run-setup.js";
export {
  collectSpecEdit,
  MAX_LAUNCH_CARD_EDIT_ROUNDS,
  resolveCappedChoice,
  withCouncilSignal,
} from "./council-run-setup.js";

export async function* runCouncil(
  topic: string,
  sessionModelId: string,
  messages: ReadonlyArray<{ role: string; content: string | unknown }>,
  sessionId: string | undefined,
  rawLlm: CouncilLLM,
  respondToQuestion: QuestionResponder,
  respondToPreflight: PreflightResponder,
  processMessageFn: (message: string) => AsyncGenerator<StreamChunk, void, unknown>,
  options?: RunCouncilOptions,
): AsyncGenerator<StreamChunk, string | null, unknown> {
  const env = createCouncilRunEnv({
    sessionModelId,
    messages,
    sessionId,
    rawLlm,
    respondToQuestion,
    respondToPreflight,
    processMessageFn,
    options,
  });
  const { stats, councilCostLine, userAborted } = env;
  // Values more than one council step writes (council-run-state.ts).
  const state = createCouncilRunState();

  const panel = yield* runRosterStep(env, state, topic);
  if (panel.halted) return null;

  const brief = yield* runBriefStep(env, panel, topic);
  if (brief.halted) return null;
  const { active } = brief;

  const debatePlanStep = yield* runDebatePlanStep(env, state, panel, brief);
  if (debatePlanStep.halted) return null;

  const launch = yield* runLaunchStep(env, panel, brief, debatePlanStep, topic);
  if (launch.halted) return null;
  // The launch card's edit round may have corrected the topic (Trap 1): write it back.
  topic = launch.topic;

  const debateStep = yield* runDebateStep(env, panel, brief, debatePlanStep, launch, topic);
  if (debateStep.halted) return null;
  const { debateState } = debateStep;

  const synthesis = yield* runSynthesisStep(env, state, panel, brief, debatePlanStep, launch, debateState, topic);
  if (synthesis.halted) return null;
  const { outcomeEnvelope } = synthesis;
  yield* runPostDebateStep(env, state, panel, brief, debatePlanStep, debateState, outcomeEnvelope, topic);

  const persisted = yield* runPersistStep(env, state, panel, brief, debatePlanStep, debateState, topic);
  if (persisted.halted) return null;

  // I8 — the session is marked completed AFTER Phase E, not before it. This
  // block used to sit here, above the execution loop: `postDebateAction` is
  // "execute_plan"/"implement", never "continue_session", so the session was
  // flagged completed and every message the N phase turns then wrote landed on
  // a session already marked done — it dropped out of the resume picker
  // mid-run. See `markSessionCompleted` below, called once execution is over.
  const markSessionCompleted = () => {
    // EXCEPT on "continue_session", where the agent keeps working in this
    // session; marking it completed is what dropped it from the resume picker.
    if (!sessionId || state.postDebateAction === "continue_session") return;
    try {
      new SessionStore(options?.cwd ?? process.cwd()).setStatus(sessionId, "completed");
    } catch (err) {
      // Non-critical (the run is over either way) but never silent: a storage
      // fault here is what makes a finished session look abandoned.
      console.error(`[council] could not mark session ${sessionId} completed: ${(err as Error)?.message}`);
    }
  };

  // CQ-16: Judge synthesis quality; confidence < 0.5 → [NEEDS HUMAN REVIEW] flag
  // CQ-17: Record council outcome to EE brain (fire-and-forget)
  void judgeCouncilOutcome(state.synthesisText)
    .then((verdict) => {
      if (userAborted()) return;
      // CQ-16: Append review flag if confidence < 0.5
      if (verdict.confidence < 0.5 && sessionId) {
        try {
          appendSystemMessage(
            sessionId,
            `[NEEDS HUMAN REVIEW] Council synthesis confidence: ${(verdict.confidence * 100).toFixed(0)}%. Reason: ${verdict.reason}`,
          );
        } catch {
          /* non-critical */
        }
      }
      // CQ-17: Record to EE brain
      recordCouncilOutcome(topic, state.synthesisText, verdict, {
        sessionId,
        durationMs: Date.now() - stats.startMs,
      });
    })
    .catch(() => {
      /* non-critical */
    });

  // ── Phase E: Execute (gated per-phase — set only by "execute_plan" on the
  // post-plan card above; never auto-fires, and never under suppressPostDebate since
  // that path skips the interactive block entirely by design) ────────────────
  //
  // I7 — this block is now inside its own try/catch/finally. It sits AFTER the
  // post-debate try/catch closes, and it was near-inert before this branch; it
  // now drives N full agent turns. A throw from `processMessage` inside the
  // `for await` would escape runCouncil entirely, skipping the stats block and
  // the terminal `{type:"done"}` below — and on the slash path also skipping
  // orchestrator.ts's `innerDoneSeen` re-emit, so the TUI consumer's `for await`
  // would never see its break boundary and the turn would hang mounted.
  if (state.executePlanPath) {
    const execStart = Date.now();
    try {
      const execResult = yield* runPlanExecution({
        cwd: options?.cwd ?? process.cwd(),
        planPath: state.executePlanPath,
        processMessage: processMessageFn,
        sessionId,
      });
      idealTrace("council.execution.done", {
        sessionId,
        completed: execResult.completed.length,
        haltedAt: execResult.haltedAt,
      });
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      console.error(`[council] plan execution threw at ${state.executePlanPath}: ${message}`);
      idealTrace("council.execution.threw", { sessionId, err: message });
      yield {
        type: "content",
        content: `\n> Plan execution stopped: ${message}\n> The plan is still on disk at ${state.executePlanPath} — re-run it after fixing the cause.\n`,
      };
    } finally {
      stats.phases.push({ name: "execution", durationMs: Date.now() - execStart });
    }
  }

  // I5 — hand the repo's FLOW workflow state back. `runPlanReview` wrote
  // `PLAN-VERIFY.md verdict: pass`, `Plan Verified: yes` and
  // `Phase: execute` (plan-phase.ts:454-460) into CWD-scoped files that
  // `canExecute` reads on every later turn in this repo. Leaving them set would
  // (a) hold the heavy-depth mutation gate open indefinitely — for a debate that
  // may have only discussed something — and (b) leave an in-flight /ideal run in
  // the same cwd on a Phase this council chose. Restore what was there before
  // the plan block, now that execution (if any) is over: the unlock is scoped to
  // the run that earned it. `PLAN-REVIEW.md` (the actual review content) is
  // deliberately left in place — it is the audit trail, not the gate token.
  if (state.flowStateBefore) {
    const restoreCwd = options?.cwd ?? process.cwd();
    try {
      if (state.flowStateBefore.planVerifyDoc === null) {
        if (existsSync(state.flowStateBefore.planVerifyPath))
          rmSync(state.flowStateBefore.planVerifyPath, { force: true });
      } else {
        writeFileSync(state.flowStateBefore.planVerifyPath, state.flowStateBefore.planVerifyDoc, "utf8");
      }
      setStateField(restoreCwd, "Plan Verified", state.flowStateBefore.planVerified ? "yes" : "no");
      // Only restorable when a phase existed: `advancePhase` cannot express
      // "there was no Phase field". Leaving the council's `execute` in that case
      // is harmless — canExecute checks the PLAN-VERIFY verdict FIRST
      // (workflow-engine.ts:229-237) and that is now back to its prior value.
      if (state.flowStateBefore.phase) advancePhase(restoreCwd, state.flowStateBefore.phase);
      idealTrace("council.flowState.restored", {
        sessionId,
        phase: state.flowStateBefore.phase,
        planVerified: state.flowStateBefore.planVerified,
        hadPlanVerifyDoc: state.flowStateBefore.planVerifyDoc !== null,
      });
    } catch (err) {
      console.error(`[council] could not restore FLOW state in ${restoreCwd}: ${(err as Error)?.message}`);
    }
  }

  // I8 — only now is the run actually over.
  markSessionCompleted();

  // ── Stats ───────────────────────────────────────────────────────────────────
  idealTrace("council.stats", { sessionId });
  const totalMs = Date.now() - stats.startMs;
  // Blocker-5 root cause: in sprintPlanningMode this runCouncil is a SUB-STEP of
  // runSprint, not a standalone turn. The terminal `{type:"done"}` chunk (and the
  // stats banner) are turn-terminal signals — forwarded verbatim by sprint-runner
  // they made the app's stream consumer STOP pulling right here, so the generator
  // suspended at these yields and never returned. sprint-runner's `planGen.next()`
  // therefore never saw `done`, and the Sprint Implementation stage never ran
  // (idle at the composer, no error). A sub-step must not emit them: skip both so
  // the generator returns cleanly and the sprint runner proceeds to implementation.
  if (!options?.sprintPlanningMode) {
    const bannerCostLine = councilCostLine();
    yield {
      type: "content",
      content:
        `\n---\n` +
        `> Council stats: ${stats.calls} API calls, ${(totalMs / 1000).toFixed(1)}s total, ` +
        `${active.length} participants, ${debateState.roundCount} rounds\n` +
        `> Phases: ${stats.phases.map((p) => `${p.name}=${(p.durationMs / 1000).toFixed(1)}s`).join(", ")}\n` +
        (bannerCostLine ? `> ${bannerCostLine}\n` : ""),
    };

    yield { type: "done" };
  }
  idealTrace("council.return", { sessionId, synthesisLen: (state.synthesisText || "").length });
  // The debate and synthesis both genuinely RAN here (unlike the early bails
  // above) — an empty `synthesisText` at this point means the synthesizer
  // itself produced nothing usable, which is a materially different failure
  // from "no reachable provider" or "no panelist opened". Record it only when
  // there is nothing else to return, so a later refinement that DID succeed
  // (synthesisFailReason cleared by that call) never gets overwritten by a
  // stale early failure.
  if (!state.synthesisText.trim() && state.synthesisFailReason) {
    stats.bailReason = { kind: "empty-synthesis", detail: state.synthesisFailReason };
  }
  return state.synthesisText || null;
}

export type { ClarifiedSpec, CouncilLLM, CouncilParticipant, CouncilStats } from "./types.js";
