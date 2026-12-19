/**
 * Council step R10 — after the synthesis, when a human is there to answer.
 *
 * ONE job: run the post-debate interaction as one fail-open unit — build the card
 * (council-post-debate-card.ts), ask it (council-post-debate-ask.ts), route the answer
 * (council-post-debate-routes.ts / council-plan-handoff.ts) — and relay the action the
 * run actually ended on, exactly once. A throw anywhere inside is logged and swallowed:
 * persistence still runs.
 */
import { idealTrace } from "../product-loop/ideal-trace.js";
import type { StreamChunk } from "../types/index.js";
import { runPlanHandoff } from "./council-plan-handoff.js";
import { askPostDebate } from "./council-post-debate-ask.js";
import { buildPostDebateCard } from "./council-post-debate-card.js";
import {
  runFollowupSynthesis,
  runRefineSections,
  runRetrySynthesis,
  runSprintPlanLock,
} from "./council-post-debate-routes.js";
import type { CouncilPostDebateContext, CouncilRunEnv, CouncilRunState } from "./council-run-state.js";
import type { CouncilBrief } from "./council-step-brief.js";
import type { CouncilDebatePlanResult } from "./council-step-debate-plan.js";
import type { CouncilPanel } from "./council-step-roster.js";
import type { DebateState, PhaseOutcomeEnvelope } from "./types.js";

export async function* runPostDebateStep(
  env: CouncilRunEnv,
  state: CouncilRunState,
  panel: CouncilPanel,
  brief: CouncilBrief,
  debatePlanStep: CouncilDebatePlanResult,
  debateState: DebateState,
  outcomeEnvelope: PhaseOutcomeEnvelope,
  topic: string,
): AsyncGenerator<StreamChunk, void, unknown> {
  const { sessionId, options } = env;
  const { leaderModelId, panelPool, pinnedMembers } = panel;
  const { spec, pilCtx } = brief;
  const { debatePlan } = debatePlanStep;
  /**
   * C1 — the TERMINAL action the post-debate block resolved to, when that
   * differs from the value the user picked on the card. `implement` is not a
   * terminal action: it only REQUESTS a plan. The plan block below resolves it
   * to `execute_plan` (the gated per-phase loop ran) or `save_exit` (the plan
   * was saved and nothing ran) — and it is that resolution, never the raw
   * `implement`, that gets relayed to the caller. Relaying `implement` is what
   * made tool-engine.ts build `postDebateContinuation("implement", …)` and run
   * a SECOND, ungated implementation turn on the raw synthesis after the phase
   * loop had already finished (and after a halt, and after save_exit, and
   * after Esc). null = the pick was already terminal; relay it verbatim.
   */
  let resolvedPostDebateAction: string | null = null;

  // ── Post-Debate AskCard: What next? ─────────────────────────────────────────
  // `suppressPostDebate` skips this ENTIRE interactive block (recommendation,
  // option set, card, respondToQuestion, the planner/plan-review/post-plan-card
  // path, postDebateAction, onPostDebateAction, and the whole routing tree). On
  // that path the agent that called `convene_council` / `runDebate` decides what
  // happens next — the CLI must not hardcode a post-council pick. The
  // persistence block below still runs (audit trail, not a decision), and the
  // function returns synthesisText as usual.
  //
  // NOTE this block holds the ONLY two consumers of the launch card's intent
  // lock: `resolveRunKind(spec.intentKind, …)` below, and the `implement` branch
  // that runs the planner + review + post-plan card. Suppressing it therefore
  // makes the intent gate cosmetic — which is exactly what `/council` did while
  // it passed the old combined `convenePath` flag (C2, 2026-08-06).
  if (sessionId && !options?.suppressPostDebate) {
    try {
      const { randomUUID } = await import("crypto");
      const postDebate: CouncilPostDebateContext = {
        env,
        state,
        topic,
        leaderModelId,
        panelPool,
        pinnedMembers,
        spec,
        pilCtx,
        debatePlan,
        debateState,
        outcomeEnvelope,
        randomUUID,
      };
      const card = buildPostDebateCard(postDebate);
      const { refinementTopics, hasEmptySections } = card;

      const { answer, isFollowupText, followupTopic } = yield* askPostDebate(postDebate, card);

      if (answer === "retry_synthesis") {
        yield* runRetrySynthesis(postDebate);
      } else if (isFollowupText) {
        yield* runFollowupSynthesis(postDebate, answer, followupTopic);
      } else if (options?.sprintPlanningMode) {
        yield* runSprintPlanLock(postDebate);
      } else if (answer === "refine" && hasEmptySections) {
        yield* runRefineSections(postDebate, refinementTopics);
      } else if (answer === "implement") {
        resolvedPostDebateAction = yield* runPlanHandoff(postDebate);
      }
      // "save_exit" falls through to normal persistence — "implement" is now
      // handled above (D3/Task 8 plan draft → review → post-plan card).

      // ── C1: the single, terminal post-debate relay ────────────────────────
      // Fires exactly once, here, AFTER every branch has run — so what the
      // caller sees is what the run actually ended on. `resolvedPostDebateAction`
      // is set only by the plan block (implement → execute_plan | save_exit);
      // every other pick is already terminal and relays verbatim.
      //
      // Measured defect this closes: index.ts fired this callback at the pick,
      // before the plan block, and never re-fired. tool-engine.ts:852 read
      // "implement" and ran postDebateContinuation's ~14K-char prose through
      // processMessage — an ungated second implementation turn that fired even
      // when the phase loop had HALTED on a failed verify.
      const effectiveAction = resolvedPostDebateAction ?? answer;
      state.postDebateAction = effectiveAction;
      idealTrace("council.postDebate.effectiveAction", { sessionId, picked: answer, effectiveAction });
      options?.onPostDebateAction?.(effectiveAction);
    } catch (err) {
      // Post-debate interaction (menu, follow-up re-synthesis, refine) is
      // non-critical to the persisted outcome, so we swallow — but NEVER
      // silently: a throw here previously vanished, hiding a "sprint plan lock
      // stalled" root cause (originally traced under the now-removed
      // `generate_plan` action id). Log it and breadcrumb it so blocker-5
      // forensics can see whether the tail was reached via an exception.
      console.error(`[council] post-debate interaction failed: ${(err as Error)?.message}`);
      idealTrace("council.postDebate.threw", { sessionId, err: (err as Error)?.message });
    }
  }
}
