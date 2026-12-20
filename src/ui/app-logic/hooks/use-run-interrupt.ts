/**
 * hooks/use-run-interrupt.ts — one job: interrupt the active run (Escape / Ctrl+C) and listen for the
 * internal interrupt key; owns the modal-keyboard-owner snapshot those listeners share.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { ModalSurfaceId } from "../../modal-focus.js";
import type { CliRenderer, KeyEvent } from "@opentui/core";
import { interruptActiveTurn, type InterruptCtx } from "../turn/interrupt.js";
import { isEscapeKey } from "../../utils/modal.js";
import type { ActiveTurnState, QueuedMessage } from "../../types.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { BtwState } from "../../components/btw-overlay.js";
import type { ChatEntry, CouncilQuestionData } from "../../../types/index.js";
import type { CouncilCardState } from "../../components/council-question-card.js";

export interface RunInterruptParams {
  activeRunIdRef: RefObject<number>;
  activeTurnRef: RefObject<ActiveTurnState | null>;
  agent: Agent;
  btwAbortRef: RefObject<AbortController | null>;
  btwStateRef: RefObject<BtwState | null>;
  clearLiveTurnUi: () => void;
  councilSteerModeRef: RefObject<boolean>;
  interruptedRunIdRef: RefObject<number | null>;
  isProcessingRef: RefObject<boolean>;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  preflightCardStateRef: RefObject<CouncilCardState | null>;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  renderer: CliRenderer;
  setBtwState: Dispatch<SetStateAction<BtwState | null>>;
  setCouncilSteerMode: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setQueuedMessages: Dispatch<SetStateAction<string[]>>;
  showSlashMenuRef: RefObject<boolean>;
}

export function useRunInterrupt(params: RunInterruptParams) {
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
    pendingCouncilQuestionRef,
    preflightCardStateRef,
    queuedMessagesRef,
    renderer,
    setBtwState,
    setCouncilSteerMode,
    setMessages,
    setQueuedMessages,
    showSlashMenuRef,
  } = params;
  // Raw, stdin and semantic key listeners share this owner snapshot. Keep it
  // stable for the key that dismisses a modal, even when its state refs close.
  const modalKeyboardOwnerRef = useRef<ModalSurfaceId | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: councilSteerModeRef, preflightCardStateRef, pendingCouncilQuestionRef, setCouncilSteerMode are stable setter/ref/callback from useCouncilViewState/useCouncilRoundsState; deps kept byte-identical (hook-contract test)
  const interruptActiveRun = useCallback(
    (key?: KeyEvent) => {
      // Built inside the memoized callback: the bindings this render captured (deps below decide staleness).
      const ctx: InterruptCtx = {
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
      };
      return interruptActiveTurn(key, ctx);
    },
    [agent, clearLiveTurnUi],
  );

  useEffect(() => {
    const onInternalKey = (key: KeyEvent) => {
      // Skip keys another handler already consumed (e.g. the council askcard
      // Esc-cancel path calls preventDefault before nulling its refs).
      if ((key as { defaultPrevented?: boolean }).defaultPrevented) return;
      if (isEscapeKey(key)) {
        interruptActiveRun(key);
      }
    };

    renderer._internalKeyInput.onInternal("keypress", onInternalKey);
    return () => {
      renderer._internalKeyInput.offInternal("keypress", onInternalKey);
    };
  }, [interruptActiveRun, renderer]);
  return { modalKeyboardOwnerRef, interruptActiveRun };
}
