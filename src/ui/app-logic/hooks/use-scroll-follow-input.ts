/**
 * hooks/use-scroll-follow-input.ts — one job: keep the transcript scroll in step with the user: snap to
 * the newest message when they start typing while scrolled up, and retire the jump pill once they
 * scroll back to the bottom by hand.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useEffect, type RefObject } from "react";
import type { CliRenderer, KeyEvent } from "@opentui/core";
import type { CouncilQuestionData, Plan } from "../../../types/index.js";
import type { CouncilCardState } from "../../components/council-question-card.js";

export interface ScrollFollowInputParams {
  activePlan: Plan | null;
  clearScrollLock: () => void;
  isPinnedExactly: () => boolean;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  preflightCardStateRef: RefObject<CouncilCardState | null>;
  renderer: CliRenderer;
  scrollLockedAway: boolean;
  scrollToBottom: () => void;
  showApiKeyModal: boolean;
  showModelPicker: boolean;
  showSandboxPicker: boolean;
  showSlashMenu: boolean;
  showWalletPicker: boolean;
}

export function useScrollFollowInput(params: ScrollFollowInputParams) {
  const {
    activePlan,
    clearScrollLock,
    isPinnedExactly,
    pendingCouncilQuestionRef,
    preflightCardStateRef,
    renderer,
    scrollLockedAway,
    scrollToBottom,
    showApiKeyModal,
    showModelPicker,
    showSandboxPicker,
    showSlashMenu,
    showWalletPicker,
  } = params;
  // Typing-to-jump-to-bottom: when the user is mid-scroll-up reading the log
  // and starts typing into the composer, snap the scroll back to the newest
  // message so their next response lands where they expect. Triggers on any
  // printable char + backspace/delete. Skipped while a modal/picker is open
  // so arrow-key nav in those overlays doesn't shift the log.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pendingCouncilQuestionRef, preflightCardStateRef are stable setter/ref/callback from useCouncilViewState/useCouncilRoundsState; deps kept byte-identical (hook-contract test)
  useEffect(() => {
    const onTypingKey = (key: KeyEvent) => {
      if (key.ctrl || key.meta) return; // modifier combos are commands
      const name = key.name ?? "";
      const isPrintable = name.length === 1 || name === "space";
      const isEdit = name === "backspace" || name === "delete";
      if (!isPrintable && !isEdit) return;
      if (
        showModelPicker ||
        showSandboxPicker ||
        showWalletPicker ||
        (activePlan?.questions?.length ?? 0) > 0 ||
        showApiKeyModal ||
        showSlashMenu ||
        pendingCouncilQuestionRef.current ||
        preflightCardStateRef.current
      ) {
        return;
      }
      // Follow the live tail while composing, but ONLY when already pinned to the
      // bottom. Typing must never inflate the jump-to-latest "N new below" pill:
      // that counter tracks new *content* arriving while the user reads history,
      // not keystrokes. Calling the soft scrollToBottom() unconditionally ran its
      // scroll-locked branch on every printable key, which did `newSinceLock += 1`
      // — so merely typing into the composer made the counter climb (the reported
      // bug). When the user is scroll-locked-away we now do nothing: no yank, no
      // miscount; the pill keeps its accurate real-content count.
      if (isPinnedExactly()) scrollToBottom();
    };
    renderer._internalKeyInput.onInternal("keypress", onTypingKey);
    return () => {
      renderer._internalKeyInput.offInternal("keypress", onTypingKey);
    };
  }, [
    renderer,
    scrollToBottom,
    isPinnedExactly,
    showModelPicker,
    showSandboxPicker,
    showWalletPicker,
    activePlan,
    showApiKeyModal,
    showSlashMenu,
  ]);

  // Retire the pill when the user scrolls back to the bottom BY HAND (mouse
  // wheel / trackpad). Previously only End (scrollToBottomForced) or new content
  // arriving while pinned could clear it, so wheeling down to the newest line
  // left a stale "N new below" sitting there — the reported bug.
  // ScrollBoxRenderable exposes no scroll event (checked @opentui/core 0.1.107:
  // scrollTo/scrollBy/scrollTop, no emitter), so a poll is the only hook. It
  // runs ONLY while the pill is up, and stops the moment it clears.
  // Same exact pin as noteStreamGrowth: if the two disagreed, one would engage
  // the lock and the other retire it on every tick, and the pill would flicker.
  useEffect(() => {
    if (!scrollLockedAway) return;
    const id = setInterval(() => {
      if (isPinnedExactly()) clearScrollLock();
    }, 200);
    return () => clearInterval(id);
  }, [scrollLockedAway, isPinnedExactly, clearScrollLock]);
}
