/**
 * turn/interrupt.ts — one job: decide whether an Escape (or the semantic interrupt) interrupts the
 * active run, and perform it. Owners first (an open modal, the slash menu, a pending askcard keep the key);
 * steer mode and /btw are backed out of; an armed /ideal autopilot is stopped between turns; otherwise
 * stage 1 clears the queue and stage 2 aborts the live turn.
 */
import type { KeyEvent } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { BtwState } from "../../components/btw-overlay.js";
import type { CouncilCardState } from "../../components/council-question-card.js";
import type { ModalSurfaceId } from "../../modal-focus.js";
import type { ActiveTurnState, QueuedMessage } from "../../types.js";
import { buildAssistantEntry } from "../../utils/format.js";
import { AUTOPILOT_STOP_TEXT } from "../../../orchestrator/ideal-autopilot.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import type { ChatEntry, CouncilQuestionData } from "../../../types/index";

export interface InterruptCtx {
  activeRunIdRef: RefObject<number>;
  activeTurnRef: RefObject<ActiveTurnState | null>;
  agent: Agent;
  btwAbortRef: RefObject<AbortController | null>;
  btwStateRef: RefObject<BtwState | null>;
  clearLiveTurnUi: () => void;
  councilSteerModeRef: RefObject<boolean>;
  interruptedRunIdRef: RefObject<number | null>;
  isProcessingRef: RefObject<boolean>;
  modalKeyboardOwnerRef: RefObject<ModalSurfaceId | null>;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  preflightCardStateRef: RefObject<CouncilCardState | null>;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  setBtwState: Dispatch<SetStateAction<BtwState | null>>;
  setCouncilSteerMode: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setQueuedMessages: Dispatch<SetStateAction<string[]>>;
  showSlashMenuRef: RefObject<boolean>;
}

export function interruptActiveTurn(key: KeyEvent | undefined, ctx: InterruptCtx): boolean {
  const {
    activeRunIdRef,
    activeTurnRef,
    agent,
    btwAbortRef,
    btwStateRef,
    clearLiveTurnUi,
    councilSteerModeRef,
    interruptedRunIdRef,
    isProcessingRef,
    modalKeyboardOwnerRef,
    pendingCouncilQuestionRef,
    preflightCardStateRef,
    queuedMessagesRef,
    setBtwState,
    setCouncilSteerMode,
    setMessages,
    setQueuedMessages,
    showSlashMenuRef,
  } = ctx;
  if (modalKeyboardOwnerRef.current || showSlashMenuRef.current) return false;
  // S5 — steer mode owns Escape: backing out of a steering instruction must
  // not abort the debate you were about to steer. Guarded HERE as well as in
  // the key reducer because this runs from a separate `_internalKeyInput`
  // subscriber whose ordering against the reducer is not guaranteed.
  if (councilSteerModeRef.current) {
    setCouncilSteerMode(false);
    key?.preventDefault();
    key?.stopPropagation();
    return true;
  }
  if (btwStateRef.current) {
    btwAbortRef.current?.abort();
    btwAbortRef.current = null;
    btwStateRef.current = null;
    setBtwState(null);
    key?.preventDefault();
    key?.stopPropagation();
    return true;
  }
  // A pending council/preflight askcard owns the Escape key: the card's
  // own handler cancels it (routed as an empty answer → save-and-exit
  // semantics). Without this guard the renderer-internal Escape listener
  // (below) also fired Stage 2 — clearLiveTurnUi() + abort() — wiping the
  // whole debate transcript the instant the user dismissed the card
  // (live-verified 2026-07-06). Mirrors the pendingCouncilQuestionRef
  // guard the typing-jump listener already has.
  if (pendingCouncilQuestionRef.current || preflightCardStateRef.current) {
    return false;
  }
  // Between turns an armed /ideal autopilot is still running (waiting for a
  // worker, or about to start the next turn): Esc is the user taking over.
  if (!isProcessingRef.current && agent.isIdealAutopilotRunning()) {
    agent.yieldIdealAutopilot("user_interrupt");
    setMessages((prev) => [
      ...prev,
      buildAssistantEntry(`⟲ /ideal autopilot stopped — ${AUTOPILOT_STOP_TEXT.user_interrupt}`, { local: true }),
    ]);
    key?.preventDefault();
    key?.stopPropagation();
    return true;
  }
  if (!isProcessingRef.current) return false;
  key?.preventDefault();
  key?.stopPropagation();

  // Stage 1: queue has items → clear queue only, keep process running
  if (queuedMessagesRef.current.length > 0) {
    queuedMessagesRef.current = [];
    setQueuedMessages([]);
    return true;
  }

  // Stage 2: queue empty → abort current process
  interruptedRunIdRef.current = activeRunIdRef.current;
  const activeAgent = activeTurnRef.current?.agent ?? agent;
  activeTurnRef.current = null;
  clearLiveTurnUi();
  activeAgent.abort();
  return true;
}
