/**
 * keys/global-combos.ts — one job: handle the global shortcuts that run BEFORE modal ownership is
 * resolved: Ctrl+G (mark surfaced experience hints as noise), the council view combos (Ctrl+O/E/T/S/F,
 * Esc out of steer mode, Ctrl+Enter), Ctrl+B (context rail), Ctrl+arrows (stance matrix / debate
 * rounds) and scroll-lock paging. Each handler returns PASS when the key is not its own, including the
 * Ctrl+Enter and scroll-lock cases that deliberately fall through to the composer.
 */
import type { KeyEvent, ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { PASS } from "./pass.js";
import { cycleRoundSelection } from "../../components/council-rail-rounds.js";
import type { PaymentApprovalCard } from "../../types.js";
import { buildAssistantEntry } from "../../utils/format.js";
import { isEscapeKey } from "../../utils/modal.js";
import { clearLastSurfacedMatches, getDefaultEEClient, getLastSurfacedMatches } from "../../../ee/intercept.js";
import { getActiveCouncilRun, requestCouncilConverge } from "../../../state/council-steer.js";
import type { ChatEntry, CouncilMessage, CouncilRoundRecord, CouncilStatusData } from "../../../types/index";
import { isScrollLockEnabled } from "../../../workflow/flags.js";

export interface GlobalComboKeyCtx {
  clearScrollLock: () => void;
  councilMessagesRef: RefObject<CouncilMessage[]>;
  councilRoundsRef: RefObject<CouncilRoundRecord[]>;
  councilStatusesRef: RefObject<CouncilStatusData[]>;
  councilSteerModeRef: RefObject<boolean>;
  engageScrollLock: () => void;
  inputRef: RefObject<TextareaRenderable | null>;
  isPinnedExactly: () => boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  scrollToBottom: () => void;
  scrollToBottomForced: () => void;
  setCouncilSteerMode: Dispatch<SetStateAction<boolean>>;
  setCouncilTodoExpanded: Dispatch<SetStateAction<boolean>>;
  setCouncilTranscriptExpanded: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setRailVisible: Dispatch<SetStateAction<boolean>>;
  setSelectedRound: Dispatch<SetStateAction<number | null>>;
  setStanceCell: Dispatch<SetStateAction<{ row: number; col: number }>>;
  setStanceMatrixOpen: Dispatch<SetStateAction<boolean>>;
  showMcpModalRef: RefObject<boolean>;
  stanceDimsRef: RefObject<{ rows: number; cols: number }>;
  stanceMatrixOpenRef: RefObject<boolean>;
  toggleTurnExpanded: (idx: number) => void;
}

export function handleExperienceNoiseKey(key: KeyEvent, ctx: GlobalComboKeyCtx): typeof PASS | undefined {
  const { setMessages } = ctx;
  // Ctrl+G — mark the most-recent surfaced experience hints as noise.
  // Sends IRRELEVANT verdict with reason='wrong_task' for every match
  // in the last intercept batch. Default to wrong_task because we can't
  // detect lang/repo mismatch from a keypress; user can use the
  // exp-feedback CLI for more precise narrowing.
  if (key.name === "g" && key.ctrl && !key.meta) {
    const matches = getLastSurfacedMatches();
    if (matches.length > 0) {
      const client = getDefaultEEClient();
      for (const m of matches) {
        try {
          client.noiseFeedback({
            pointId: m.principleUuid,
            collection: m.collection,
            reason: "wrong_task",
          });
        } catch {
          /* fail-open */
        }
      }
      clearLastSurfacedMatches();
      setMessages((prev) => [
        ...prev,
        buildAssistantEntry(`🚫 [Experience] Marked ${matches.length} hint(s) as noise (wrong_task).`),
      ]);
    }
    return;
  }
  return PASS;
}

export function handleCouncilViewKey(key: KeyEvent, ctx: GlobalComboKeyCtx): typeof PASS | undefined {
  const {
    councilMessagesRef,
    councilStatusesRef,
    councilSteerModeRef,
    scrollToBottom,
    setCouncilSteerMode,
    setCouncilTodoExpanded,
    setCouncilTranscriptExpanded,
    setMessages,
    setStanceMatrixOpen,
    showMcpModalRef,
    toggleTurnExpanded,
  } = ctx;
  // Ctrl+O — toggle the council debate transcript pill between the collapsed
  // summary/tail and the full back-and-forth. Global (unbound elsewhere); a
  // no-op visually when no debate turns exist, so an unconditional toggle is
  // safe and avoids threading councilMessages into this useCallback.
  // NOT while /mcp is open: its own ctrl+o is "OAuth sign-in", and this
  // handler runs first — its unconditional return made that key dead
  // (harness mcp-oauth.spec: ctrl+o on a selected server never reached
  // signInMcpOAuth — zero DCR registrations at the fixture server).
  if (key.name === "o" && key.ctrl && !key.meta && !showMcpModalRef.current) {
    setCouncilTranscriptExpanded((v) => !v);
    return;
  }

  // Ctrl+E — peek the full todo panel while it is auto-collapsed during a
  // council debate (app.tsx collapses it to one line so the debate scrollbox
  // keeps its height). Scoped to an ACTIVE council: app.tsx only collapses
  // the panel when `councilStatuses.length > 0`, so outside a debate this
  // toggle is invisible — and an unconditional `return` here swallowed the
  // key before the transcript expand handler below could ever see it,
  // making every "ctrl+e expand" affordance in the message log dead.
  if (key.name === "e" && key.ctrl && !key.meta && councilStatusesRef.current.length > 0) {
    setCouncilTodoExpanded((v) => !v);
    return;
  }

  // Ctrl+T — stance matrix (design S4): where each panelist stands on each
  // success criterion. Scoped to an ACTIVE council the same way Ctrl+E is,
  // so the key stays available to the terminal outside a debate. Does NOT
  // `return` when no council is running, or it would swallow the key.
  if (key.name === "t" && key.ctrl && !key.meta && councilStatusesRef.current.length > 0) {
    setStanceMatrixOpen((v) => !v);
    return;
  }

  // Esc cancels steer mode BEFORE the interrupt handlers below see the key —
  // otherwise backing out of a steer would abort the whole council, which is
  // the opposite of what the user asked for.
  // The interrupt listener is a SEPARATE `_internalKeyInput` subscriber, so
  // returning here is not enough to stop it — it only skips keys marked
  // defaultPrevented (see its comment at the onInternalKey handler).
  if (isEscapeKey(key) && councilSteerModeRef.current) {
    setCouncilSteerMode(false);
    key.preventDefault?.();
    return;
  }

  // Ctrl+S — arm steer mode (design S5). Gated on a debate that is actually
  // listening: `getActiveCouncilRun()` is registered by the debate loop, so
  // this can never arm a mode whose input would go nowhere. Does NOT return
  // when no debate is live, leaving Ctrl+S free for the terminal.
  if (key.name === "s" && key.ctrl && !key.meta && getActiveCouncilRun()) {
    setCouncilSteerMode((v) => !v);
    return;
  }

  // Ctrl+F — force convergence (design S5 option 2 / S4 footer). Takes effect
  // at the NEXT round boundary: the round in flight finishes and is graded,
  // so nothing already paid for is thrown away.
  if (key.name === "f" && key.ctrl && !key.meta && getActiveCouncilRun()) {
    if (requestCouncilConverge(getActiveCouncilRun())) {
      setMessages((prev) => [
        ...prev,
        buildAssistantEntry(
          "→ Convergence requested. The council finishes the round in flight, grades it, then goes straight to synthesis.",
        ),
      ]);
      setTimeout(scrollToBottom, 10);
    }
    return;
  }

  // Ctrl+↵ — expand the newest council debate turn (design S3). The mouse
  // route is onMouseDown on the affordance row; this is its keyboard twin.
  // Targets the LAST turn because that is the one being read when a long
  // body gets clipped mid-argument. Scoped to a council with turns, and does
  // NOT return otherwise so a plain Ctrl+↵ still reaches the composer.
  if (key.name === "return" && key.ctrl && !key.meta) {
    const msgs = councilMessagesRef.current;
    let last = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.kind !== "synthesis") {
        last = i;
        break;
      }
    }
    if (last >= 0) {
      toggleTurnExpanded(last);
      return;
    }
  }
  return PASS;
}

export function handleRailToggleKey(key: KeyEvent, ctx: GlobalComboKeyCtx): typeof PASS | undefined {
  const { setRailVisible } = ctx;
  // Ctrl+B — toggle the right context rail (MUONROI_CONTEXT_RAIL). No-op
  // visually when the rail flag is off or the terminal is too narrow; the
  // toggle only flips intent, app.tsx gates actual rendering on width.
  if (key.name === "b" && key.ctrl && !key.meta) {
    setRailVisible((v) => !v);
    return;
  }
  return PASS;
}

export function handleCouncilNavKey(key: KeyEvent, ctx: GlobalComboKeyCtx): typeof PASS | undefined {
  const { councilRoundsRef, inputRef, setSelectedRound, setStanceCell, stanceDimsRef, stanceMatrixOpenRef } = ctx;
  // P2/D — Ctrl+←/→ scope the main transcript to a single debate round (and
  // back to the global view). Composer-aware: only when the prompt is empty,
  // so Ctrl+arrows still do word-nav while composing. No-op when no rounds
  // exist. Mirrors the rail's clickable round list (council-rail-rounds).
  // While the stance matrix is open it OWNS Ctrl+←/→ (design S4: "columns
  // scroll with ctrl+←/→, same binding as round scoping"). Checked before
  // the round-scoping branch below, since only one of them can have the key.
  // The matrix clamps the offset to its own visible-column count, so an
  // over-page here is a no-op rather than a blank matrix.
  if (
    key.ctrl &&
    !key.meta &&
    stanceMatrixOpenRef.current &&
    (key.name === "left" || key.name === "right" || key.name === "up" || key.name === "down")
  ) {
    const composerEmpty = !(inputRef.current?.plainText ?? "").trim();
    if (composerEmpty) {
      const { rows, cols } = stanceDimsRef.current;
      const horizontal = key.name === "left" || key.name === "right";
      const step = key.name === "right" || key.name === "down" ? 1 : -1;
      setStanceCell((cur) => {
        const limit = (horizontal ? cols : rows) - 1;
        if (limit < 0) return cur;
        const next = Math.max(0, Math.min(limit, (horizontal ? cur.col : cur.row) + step));
        return horizontal
          ? { row: Math.min(cur.row, Math.max(0, rows - 1)), col: next }
          : { row: next, col: Math.min(cur.col, Math.max(0, cols - 1)) };
      });
      // No paging call here on purpose: the matrix scrolls its own column
      // window to keep the selection visible (windowStart), which only moves
      // when the cursor leaves the window. Stepping an offset in lockstep
      // would slide the whole matrix under the user on every press.
      return;
    }
  }

  if (key.ctrl && !key.meta && (key.name === "left" || key.name === "right")) {
    const rounds = councilRoundsRef.current;
    if (rounds.length > 0) {
      const composerEmpty = !(inputRef.current?.plainText ?? "").trim();
      if (composerEmpty) {
        const nums = rounds.map((r) => r.round);
        setSelectedRound((cur) => cycleRoundSelection(nums, cur, key.name === "right" ? 1 : -1));
        return;
      }
    }
  }
  return PASS;
}

export function handleScrollLockKey(
  key: KeyEvent,
  ctx: GlobalComboKeyCtx,
  approvalCardNow: PaymentApprovalCard | null,
): typeof PASS | undefined {
  const { clearScrollLock, engageScrollLock, inputRef, isPinnedExactly, scrollRef, scrollToBottomForced } = ctx;
  // Scroll-lock navigation (MUONROI_SCROLL_LOCK). PageUp/PageDown page the
  // transcript by one viewport whatever the composer holds (the composer has
  // no use for them, and the text is left untouched). End re-pins to the live
  // tail only when the composer is empty, so End still moves the cursor
  // while composing.
  if (!approvalCardNow?.workerApproval && isScrollLockEnabled() && !key.ctrl && !key.meta) {
    const composerEmpty = !(inputRef.current?.plainText ?? "").trim();
    const isPageKey = key.name === "pageup" || key.name === "pagedown";
    if (isPageKey || (composerEmpty && key.name === "end")) {
      const sb = scrollRef.current;
      if (key.name === "end") {
        scrollToBottomForced();
        return;
      }
      if (sb) {
        const vpH = (sb.viewport as unknown as { height?: number }).height ?? 10;
        const page = Math.max(1, vpH - 1);
        try {
          sb.scrollBy(key.name === "pageup" ? -page : page);
        } catch {
          /* */
        }
        // Paging up leaves the tail; paging back to bottom clears the pill.
        // Engaging on pageup is what was missing: the lock was only ever set
        // from scrollToBottom(), i.e. when new content ARRIVED while away
        // from the tail. Paging up therefore surfaced the pill only if a
        // render happened to follow — measured as engaging on one run and
        // not the next. Setting it here makes it depend on the key, not on
        // whether the stream was still flushing.
        if (key.name === "pageup" && !isPinnedExactly()) engageScrollLock();
        if (key.name === "pagedown" && isPinnedExactly()) clearScrollLock();
      }
      return;
    }
  }
  return PASS;
}
