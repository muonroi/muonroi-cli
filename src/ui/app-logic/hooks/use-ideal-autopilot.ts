/**
 * hooks/use-ideal-autopilot.ts — one job: arm the /ideal host autopilot step (idealAutopilotStepRef) that
 * runs when a turn of an orchestrator-role run ends.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import { runIdealAutopilotStep, type AutopilotCtx } from "../turn/autopilot.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { ChatEntry, CouncilQuestionData } from "../../../types/index.js";
import type { CouncilCardState } from "../../components/council-question-card.js";
import type { ToastLevel } from "../../components/Toast.js";
import type { QueuedMessage } from "../../types.js";
import type { SafetyOverrideVerdict } from "../../../orchestrator/safety-askcard.js";

export interface IdealAutopilotParams {
  agent: Agent;
  askUserResolversRef: RefObject<Map<string, (answer: string) => void>>;
  finishTurnProcessing: () => void;
  idealAutopilotStepRef: RefObject<
    (turn: { error?: string | null | undefined; transient?: boolean | undefined }) => void
  >;
  isProcessingRef: RefObject<boolean>;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  preflightCardStateRef: RefObject<CouncilCardState | null>;
  processMessageRef: RefObject<
    (
      text: string,
      displayText?: string | undefined,
      internalActivity?: boolean | "autopilot" | undefined,
    ) => void | Promise<void>
  >;
  pushToast: (level: ToastLevel, text: string) => void;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  safetyOverrideResolversRef: RefObject<Map<string, (verdict: SafetyOverrideVerdict) => void>>;
  scrollToBottom: () => void;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  toolLoopCapResolversRef: RefObject<Map<string, (verdict: "continue" | "stop") => void>>;
}

export function useIdealAutopilot(params: IdealAutopilotParams) {
  const {
    agent,
    askUserResolversRef,
    finishTurnProcessing,
    idealAutopilotStepRef,
    isProcessingRef,
    pendingCouncilQuestionRef,
    preflightCardStateRef,
    processMessageRef,
    pushToast,
    queuedMessagesRef,
    safetyOverrideResolversRef,
    scrollToBottom,
    setMessages,
    toolLoopCapResolversRef,
  } = params;
  // Host autopilot of an orchestrator-role /ideal run (orchestrator/ideal-autopilot.ts).
  // Called when a turn of the run ends. The agent decides from host-observable facts
  // (root goal complete? budget? progress? workers running?); this only applies it:
  // start the next turn as a visible host turn, or say why the run stopped. A no-op
  // for any session without an armed autopilot.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pendingCouncilQuestionRef, preflightCardStateRef are stable setter/ref/callback from useCouncilViewState/useCouncilRoundsState; deps kept byte-identical (hook-contract test)
  useEffect(() => {
    idealAutopilotStepRef.current = (turn) => {
      // Built when the step runs: the bindings this effect run captured (deps below decide staleness).
      const ctx: AutopilotCtx = {
        agent,
        askUserResolversRef,
        finishTurnProcessing,
        isProcessingRef,
        pendingCouncilQuestionRef,
        preflightCardStateRef,
        processMessageRef,
        pushToast,
        queuedMessagesRef,
        safetyOverrideResolversRef,
        scrollToBottom,
        setMessages,
        toolLoopCapResolversRef,
      };
      runIdealAutopilotStep(turn, ctx);
    };
  }, [agent, finishTurnProcessing, pushToast, scrollToBottom]);
}
