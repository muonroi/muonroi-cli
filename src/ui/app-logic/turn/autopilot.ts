/**
 * turn/autopilot.ts — one job: apply the /ideal host autopilot's decision when a turn of an
 * orchestrator-role run ends: yield to the user (busy composer, queued input), otherwise ask the agent and
 * either start the next visible host turn or report why the run stopped.
 */
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { CouncilCardState } from "../../components/council-question-card.js";
import type { ToastLevel } from "../../components/Toast.js";
import type { QueuedMessage } from "../../types.js";
import { buildAssistantEntry } from "../../utils/format.js";
import { AUTOPILOT_STOP_TEXT } from "../../../orchestrator/ideal-autopilot.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import type { SafetyOverrideVerdict } from "../../../orchestrator/safety-askcard.js";
import type { ChatEntry, CouncilQuestionData } from "../../../types/index";
import { logger } from "../../../utils/logger.js";

export interface AutopilotCtx {
  agent: Agent;
  askUserResolversRef: RefObject<Map<string, (answer: string) => void>>;
  finishTurnProcessing: () => void;
  isProcessingRef: RefObject<boolean>;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  preflightCardStateRef: RefObject<CouncilCardState | null>;
  processMessageRef: RefObject<
    (text: string, displayText?: string, internalActivity?: boolean | "autopilot") => Promise<void> | void
  >;
  pushToast: (level: ToastLevel, text: string) => void;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  safetyOverrideResolversRef: RefObject<Map<string, (verdict: SafetyOverrideVerdict) => void>>;
  scrollToBottom: () => void;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  toolLoopCapResolversRef: RefObject<Map<string, (verdict: "continue" | "stop") => void>>;
}

export function runIdealAutopilotStep(turn: { error?: string | null; transient?: boolean }, ctx: AutopilotCtx): void {
  const {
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
  } = ctx;
  // A turn (typed, queued, another host turn) already owns the composer: the user is driving.
  if (isProcessingRef.current) return;
  // Something the user typed during the turn is still queued (the /ideal slash turn does not drain the queue): it wins.
  if (queuedMessagesRef.current.length > 0) {
    agent.yieldIdealAutopilot("user_message");
    finishTurnProcessing();
    return;
  }
  void (async () => {
    const awaitingHuman =
      pendingCouncilQuestionRef.current !== null ||
      preflightCardStateRef.current !== null ||
      askUserResolversRef.current.size > 0 ||
      toolLoopCapResolversRef.current.size > 0 ||
      safetyOverrideResolversRef.current.size > 0;
    try {
      const decision = await agent.idealAutopilotAfterTurn({
        error: turn.error ?? null,
        transient: turn.transient === true,
        awaitingHuman,
      });
      if (decision.action === "continue") {
        // Re-check after the await: the user may have typed or pressed Esc while the host measured.
        if (isProcessingRef.current || !agent.isIdealAutopilotRunning()) return;
        void processMessageRef.current(decision.prompt, decision.label, "autopilot");
      } else if (decision.action === "stop") {
        const text = `⟲ /ideal autopilot stopped — ${AUTOPILOT_STOP_TEXT[decision.reason]}${
          decision.detail && decision.detail !== AUTOPILOT_STOP_TEXT[decision.reason] ? ` (${decision.detail})` : ""
        }\n`;
        setMessages((prev) => [...prev, buildAssistantEntry(text, { local: true })]);
        pushToast(decision.reason === "complete" ? "info" : "warn", text.trim());
        setTimeout(scrollToBottom, 10);
      }
    } catch (err) {
      logger.error("ui", "/ideal autopilot step failed", {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
    }
  })();
}
