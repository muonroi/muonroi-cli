/**
 * keys/halt-card.ts — one job: handle keys while the /ideal halt-recovery card owns the keyboard
 * (move the selection, run the chosen recovery option, or dismiss).
 */
import type { Agent } from "../../../orchestrator/orchestrator";
import type { HaltChunk } from "../../../product-loop/types.js";
import { continueAsCouncil } from "../../../scaffold/continue-as-council.js";
import { logUIInteraction } from "../../../storage/index.js";
import { logger } from "../../../utils/logger.js";
import { initialInitNewFormState, type InitNewFormState } from "../../components/init-new-form-card.js";
import {
  initialPointToExistingFormState,
  type PointToExistingFormState,
} from "../../components/point-to-existing-form-card.js";
import type { LiveRef, LiveUpdate } from "../../live-state.js";
import { modalOwnsKeyboard, type ModalSurfaceId } from "../../modal-focus.js";
import { isEscapeKey } from "../../utils/modal.js";
import { PASS } from "./pass.js";
import type { KeyEvent } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";

export interface HaltCardKeyCtx {
  activeHaltCard: HaltChunk | null;
  agent: Agent;
  haltSelectedIndexRef: LiveRef<number>;
  handleCommand: (cmd: string) => boolean;
  interruptActiveRun: (key?: KeyEvent) => boolean;
  lastIdealIdeaRef: RefObject<string>;
  setActiveHaltCard: Dispatch<SetStateAction<HaltChunk | null>>;
  setCouncilProgress: Dispatch<
    SetStateAction<{
      status: "running" | "done" | "error";
      specPath: string;
      hasContent: boolean;
      error?: string;
    } | null>
  >;
  setHaltSelectedIndex: (update: LiveUpdate<number>) => void;
  setInitNewForm: (update: LiveUpdate<InitNewFormState | null>) => void;
  setPointToExistingForm: Dispatch<SetStateAction<PointToExistingFormState | null>>;
}

export function handleHaltCardKey(
  key: KeyEvent,
  ctx: HaltCardKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    activeHaltCard,
    agent,
    haltSelectedIndexRef,
    handleCommand,
    interruptActiveRun,
    lastIdealIdeaRef,
    setActiveHaltCard,
    setCouncilProgress,
    setHaltSelectedIndex,
    setInitNewForm,
    setPointToExistingForm,
  } = ctx;
  // Halt recovery card intercepts all input until dismissed.
  if (activeHaltCard && modalOwnsKeyboard(modalOwnerNow, "ideal-halt-card")) {
    if (isEscapeKey(key)) {
      setActiveHaltCard(null);
      setHaltSelectedIndex(0);
      return;
    }
    if (key.name === "up") {
      setHaltSelectedIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down") {
      setHaltSelectedIndex((i) => Math.min(activeHaltCard.recovery_options.length - 1, i + 1));
      return;
    }
    if (key.name === "return") {
      // `deriveHaltRecommendation` returns -1 when every offered option is
      // destructive: nothing is pre-selected, so Enter must not stand in for
      // a choice the user never made. ↑/↓ moves onto the list first.
      const haltIndexNow = haltSelectedIndexRef.current;
      if (haltIndexNow < 0) return;
      const chosen = activeHaltCard.recovery_options[haltIndexNow];
      if (chosen) {
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "halt_card_answered",
          data: { chosenId: chosen.id, chosenLabel: chosen.label, index: haltIndexNow },
        });
        if (chosen.id === "init_new") {
          // Abort any in-flight LLM stream so its text reply doesn't bleed
          // into the TUI while the init-new form runs (observed session
          // 6ff8dabe1aa7: hot-path "Bạn muốn tạo..." reply landed 20s
          // after halt-card was answered, mid-scaffold).
          interruptActiveRun();
          setInitNewForm(initialInitNewFormState(lastIdealIdeaRef.current));
          setActiveHaltCard(null);
          setHaltSelectedIndex(0);
          return;
        }
        if (chosen.id === "point_to_existing") {
          interruptActiveRun();
          setPointToExistingForm(initialPointToExistingFormState());
          setActiveHaltCard(null);
          setHaltSelectedIndex(0);
          return;
        }
        if (chosen.id === "continue_as_council") {
          interruptActiveRun();
          setActiveHaltCard(null);
          setHaltSelectedIndex(0);
          void continueAsCouncil({ prompt: activeHaltCard.detail ?? "(no prompt)" })
            .then((r) => {
              setCouncilProgress({ status: "done", specPath: r.specPath, hasContent: r.hasContent });
            })
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              setCouncilProgress({ status: "error", specPath: "", hasContent: false, error: msg });
            });
          setCouncilProgress({ status: "running", specPath: "", hasContent: false });
          return;
        }
        // A — sprint-break recovery. Resume/Retry/Abort re-dispatch through
        // the existing `/ideal` slash pipeline; the runId is optional because
        // runResume/runAbort auto-detect the newest incomplete run (A/B).
        if (chosen.id === "resume" || chosen.id === "retry" || chosen.id === "skip_verify" || chosen.id === "abort") {
          interruptActiveRun();
          const rid = activeHaltCard.runId ? ` ${activeHaltCard.runId}` : "";
          setActiveHaltCard(null);
          setHaltSelectedIndex(0);
          if (chosen.id === "abort") {
            handleCommand(`/ideal abort${rid}`);
          } else {
            if (chosen.id === "skip_verify") {
              // Consumed by sprint-runner Step 5; reset on the next fresh start.
              process.env.MUONROI_SPRINT_SKIP_VERIFY = "1";
            }
            handleCommand(`/ideal resume${rid}`);
          }
          return;
        }
        logger.warn("ui", "Halt recovery received an unknown option", { optionId: chosen.id });
      }
      setActiveHaltCard(null);
      setHaltSelectedIndex(0);
      return;
    }
    return;
  }
  return PASS;
}
