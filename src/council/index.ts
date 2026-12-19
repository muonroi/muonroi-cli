/**
 * The council's public surface.
 *
 * ONE job: drive `runCouncil` — build the run environment and state
 * (council-run-state.ts), then run each council step in order (council-step-*.ts),
 * returning null when a step halts — and re-export the council helpers callers
 * import from here. Test files replace this module wholesale
 * (`{ runCouncil: vi.fn() }`), so no step module may import it.
 */
import type { StreamChunk } from "../types/index.js";
import type { RunCouncilOptions } from "./council-run-setup.js";
import { createCouncilRunEnv, createCouncilRunState } from "./council-run-state.js";
import { runBriefStep } from "./council-step-brief.js";
import { runDebateStep } from "./council-step-debate.js";
import { runDebatePlanStep } from "./council-step-debate-plan.js";
import { runFinishStep } from "./council-step-finish.js";
import { runLaunchStep } from "./council-step-launch.js";
import { runPersistStep } from "./council-step-persist.js";
import { runPostDebateStep } from "./council-step-post-debate.js";
import { runRosterStep } from "./council-step-roster.js";
import { runSynthesisStep } from "./council-step-synthesis.js";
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
  // Values more than one council step writes (council-run-state.ts).
  const state = createCouncilRunState();

  const panel = yield* runRosterStep(env, state, topic);
  if (panel.halted) return null;

  const brief = yield* runBriefStep(env, panel, topic);
  if (brief.halted) return null;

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

  return yield* runFinishStep(env, state, brief, debateState, topic);
}

export type { ClarifiedSpec, CouncilLLM, CouncilParticipant, CouncilStats } from "./types.js";
