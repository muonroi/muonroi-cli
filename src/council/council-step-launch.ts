/**
 * Council step R6 — the launch card.
 *
 * ONE job: show the last card before money is spent (when a human can answer it) and
 * turn the answer into the run's shape: start, cheap run, intent lock, a corrected
 * topic/outcome (edit rounds), or refine/cancel (the run stops). Returns the topic the
 * debate must argue — possibly edited — for the driver to write back.
 */
import { detectProviderForModel } from "../providers/runtime.js";
import type { StreamChunk } from "../types/index.js";
import { getCouncilLanguage } from "../utils/settings.js";
import {
  collectSpecEdit,
  MAX_LAUNCH_CARD_EDIT_ROUNDS,
  resolveCappedChoice,
  willShowLaunchCard,
} from "./council-run-setup.js";
import type { CouncilRunEnv, CouncilStepResult } from "./council-run-state.js";
import type { CouncilBrief } from "./council-step-brief.js";
import type { CouncilDebatePlanResult } from "./council-step-debate-plan.js";
import type { CouncilPanel } from "./council-step-roster.js";
import { INTENT_COPY, parseIntentAnswer } from "./intent-card.js";
import { buildLaunchCard, cheapRunShape, EDIT_SPEC_OPTION_VALUE } from "./launch-card.js";
import { historicalUsdPerRound } from "./spend-log.js";
import type { CouncilParticipant } from "./types.js";
import { coerceIntentKind } from "./types.js";

/** The run shape the launch card settled on. */
export interface CouncilLaunch {
  /** The topic the debate argues: the caller's, or the launch card's edit. */
  topic: string;
  launchRounds: number;
  launchParticipants: CouncilParticipant[];
  launchCostAware: boolean;
}

export async function* runLaunchStep(
  env: CouncilRunEnv,
  panel: CouncilPanel,
  brief: CouncilBrief,
  debatePlanStep: CouncilDebatePlanResult,
  topic: string,
): AsyncGenerator<StreamChunk, CouncilStepResult<CouncilLaunch>, unknown> {
  const { sessionId, respondToQuestion, options, costAware, userAborted, terminalDone } = env;
  const { leaderModelId } = panel;
  const { active, spec } = brief;
  const { researchSkipOverride, debatePlan } = debatePlanStep;
  // ── S1: launch configurator ─────────────────────────────────────────────────
  // The last point before money is spent. Shown only when a human is there to
  // answer: `suppressPreDebateCards` (agent-convened — convene_council /
  // runDebate) and sprintPlanningMode (no human turn at all) would both be
  // blocked by a card nobody can answer — the same gating the preflight approval
  // card uses. Both the `/council` slash path and auto-council DO show it.
  //
  // Ordering limitation (Amendment A2, same class as the D1 correction above
  // `runCouncil` in the design doc): this card — and its edit round below —
  // fire AFTER `debatePlan` was already computed a few lines up from the
  // PRE-edit `topic`/`spec`. An edit here corrects `topic` and `spec` for
  // everything from `runDebate` onward (research, opening statements, debate,
  // synthesis, persistence — see Trap 1), but it does NOT retroactively
  // change what was already decided from the misread topic: the panel
  // (`active`, resolved earlier), the debate stances and `outputShape.kind`
  // (`debatePlan`, computed at the `planDebate` call above), the PIL
  // classification (`pilCtx`), the EE warnings prefetch (`eePromise`), or the
  // leader's research-need verdict (`evaluateResearchNeed`). A user who fixes
  // a badly-misread topic here still gets a panel and a debate shape chosen
  // for the misreading — the debate argues the corrected problem through a
  // lens picked for the wrong one. Moving the card before `planDebate` would
  // fix this but is a materially larger change (also re-running PIL/EE/
  // research-need per edit round) than this task — see the design doc's
  // Amendment A2 section for the fuller writeup. Not fixed here.
  let launchRounds = debatePlan.plannedRounds ?? 3;
  let launchParticipants = active;
  let launchCostAware = costAware;
  // Debt 3 reachability audit: the `respondToQuestion` await inside this block
  // (~line 1420) has no deadline, but `willShowLaunchCard` already excludes
  // every unattended caller: /ideal's sprint-internal `runCouncil` calls pass
  // `sprintPlanningMode: true` (product-loop/item-debate-runner.ts:539,
  // product-loop/sprint-runner.ts:1841), and every agent-convened council
  // (`convene_council`, the runDebate tool, tool-engine.ts:1172/3940) sets
  // `suppressPreDebateCards: true`. /ideal's own initial (CB-1) debate never
  // reaches this module at all — it calls `runDebate` directly, and the launch
  // card lives only inside `runCouncil`. Only the interactive `/council` slash
  // command and the CLI-heuristic auto-council (tool-engine.ts:915) leave the
  // card live, and both run with a human at the composer — correct to wait.
  if (willShowLaunchCard(sessionId, options?.suppressPreDebateCards, options?.sprintPlanningMode, userAborted())) {
    const proposedKind = coerceIntentKind(debatePlan.outputShape.kind);
    // Amendment A2 — the card is rendered in a loop so "Edit topic or outcome"
    // can re-render it with the corrected values instead of starting the run.
    // `choice` is read after the loop breaks; `editRounds` bounds the loop
    // (MAX_LAUNCH_CARD_EDIT_ROUNDS) so a pathological "always edit" answer
    // (real user or a misbehaving headless caller) cannot spin forever — once
    // the cap is hit the card stops OFFERING the edit option
    // (`allowEdit: editRounds < MAX_LAUNCH_CARD_EDIT_ROUNDS`), which forces
    // the next answer down the start/cheap/refine/cancel path below.
    let choice = "";
    let editRounds = 0;
    for (;;) {
      const card = buildLaunchCard({
        topic,
        leaderModelId,
        participants: active.map((p) => ({ role: p.role, model: p.model, stanceName: p.stance?.name })),
        plannedRounds: launchRounds,
        researchOn: !researchSkipOverride,
        costAware,
        language: getCouncilLanguage(),
        usdPerRound: historicalUsdPerRound(),
        intent: { proposedKind, intentSummary: debatePlan.intentSummary },
        problemStatement: spec.problemStatement,
        successCriteria: spec.successCriteria,
        allowEdit: editRounds < MAX_LAUNCH_CARD_EDIT_ROUNDS,
        providerOf: (modelId) => {
          try {
            return detectProviderForModel(modelId);
          } catch (err) {
            // An unresolvable provider just drops out of the lineup summary —
            // better a shorter line than a fabricated vendor name.
            console.error(
              `[council/index] providerOf lookup failed for model "${modelId}": ${(err as Error)?.message}`,
            );
            return undefined;
          }
        },
      });
      const setupQuestionId = `council-setup-${sessionId}-${editRounds}`;
      yield {
        type: "council_question",
        content: "",
        councilQuestion: {
          questionId: setupQuestionId,
          phase: "council-setup",
          question: card.question,
          context: card.context,
          isRequired: true,
          options: card.options,
          defaultIndex: card.defaultIndex,
        },
      } as StreamChunk;
      choice = (await respondToQuestion(setupQuestionId)).trim();
      // U1 — this "council-setup" launch card is never echoed as a literal
      // "↳ <answer>" (the narrative lines below report DIFFERENT information —
      // intent lock / cheap-run shape / cancel — never the raw choice), so
      // nothing downstream consumes `wasAnsweredByCard` for this questionId.
      // Drain it on every loop iteration (including the one that breaks the
      // loop) so it cannot linger in CouncilManager's `_cardAnsweredQuestionIds`.
      respondToQuestion.wasAnsweredByCard?.(setupQuestionId);

      // Trap 2 — this check runs BEFORE parseIntentAnswer and is an exact-
      // string match against a sentinel that is not a member of IntentKind
      // and not "start"/"cheap"/"refine"/"cancel" (see EDIT_SPEC_OPTION_VALUE
      // doc comment + collectSpecEdit doc comment above). It can only be
      // reached by picking the dedicated `kind:"choice"` edit option — never
      // by freetext typed elsewhere — so it cannot collide with a genuine
      // intent pick.
      if (choice !== EDIT_SPEC_OPTION_VALUE || editRounds >= MAX_LAUNCH_CARD_EDIT_ROUNDS) break;
      editRounds++;
      const edited = yield* collectSpecEdit(spec, sessionId, editRounds, respondToQuestion);
      spec.problemStatement = edited.problemStatement;
      spec.successCriteria = edited.successCriteria;
      // Trap 1 — index.ts passes BOTH `spec` and `topic` to runDebate (the
      // `runDebate(spec, { topic, ... }, llm)` call further below in this
      // function). `topic` is a plain function parameter (not const), so it
      // is directly reassignable; writing only spec.problemStatement would
      // leave the raw original topic flowing into the debate config and
      // silently diverge from what the card just showed the user.
      topic = edited.problemStatement;
      yield { type: "content", content: "\n> Topic/outcome updated — showing the corrected card.\n" };
      // Loop back: re-render, do NOT start the run.
    }
    // See resolveCappedChoice's doc comment: the loop can exit via the cap
    // disjunct with `choice` still holding the sentinel; clamp it explicitly
    // rather than leaning on parseIntentAnswer's unknown-value fallback.
    choice = resolveCappedChoice(choice);
    // An intent pick is not a run-shape pick: record it and keep the card's
    // shape defaults (start). Anything else falls through to the existing
    // start/cheap/refine/cancel handling untouched.
    const pickedKind = parseIntentAnswer(choice, proposedKind);
    const choseIntent = choice === pickedKind;
    const isTerminalChoice = choice === "cancel" || choice === "refine";
    if (isTerminalChoice) {
      yield {
        type: "content",
        content:
          choice === "refine"
            ? "\n> Council not started — refine the topic and run `/council` again. Nothing was spent.\n"
            : "\n> Council cancelled before the debate started. Nothing was spent.\n",
      };
      yield* terminalDone();
      return { halted: true };
    }
    // Only lock spec.intentKind (and confirm it) once the run is actually
    // proceeding — a cancelled/refine run terminates above and the write
    // would otherwise be discarded on a spec that never leaves this scope.
    spec.intentKind = pickedKind;
    options?.onIntentLocked?.(pickedKind);
    if (choseIntent) {
      yield { type: "content", content: `\n> Intent locked: ${INTENT_COPY[pickedKind].label}.\n` };
    }
    if (choice === "cheap") {
      const shape = cheapRunShape({ plannedRounds: launchRounds, panelSize: active.length });
      launchRounds = shape.rounds;
      // Trim from the END so the planner's own ordering decides who is kept —
      // it ordered the stances, and re-ranking them here would silently drop a
      // lens the leader considered essential.
      launchParticipants = active.slice(0, shape.panelists);
      launchCostAware = true;
      yield {
        type: "content",
        content: `\n> Cheap run: ${shape.rounds} round(s), ${launchParticipants.length} panelists, cost-aware model tier.\n`,
      };
    }
  }
  return { halted: false, topic, launchRounds, launchParticipants, launchCostAware };
}
