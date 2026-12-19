/**
 * keys/setup-cards.ts — one job: handle keys while a setup card owns the keyboard: the MCP
 * needs-key card, the Experience Engine connect card and the LSP setup card.
 */
import type { KeyEvent } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { PASS } from "./pass.js";
import { buildEeConnectActions } from "../../ee-connect-controller.js";
import { buildLspSetupLanguages, toggleLspLanguage } from "../../lsp-setup-controller.js";
import { modalOwnsKeyboard, type ModalSurfaceId } from "../../modal-focus.js";
import type { EeConnectCardMode } from "../../modals/ee-connect-card.js";
import type { LspSetupCardMode } from "../../modals/lsp-setup-card.js";
import type { NeedsKeyCardMode } from "../../modals/mcp-needs-key-card.js";
import { buildNeedsKeyActions } from "../../needs-key-controller.js";
import { isEscapeKey } from "../../utils/modal.js";
import type { MissingKeyServer } from "../../../mcp/key-requirements";

export interface SetupCardKeyCtx {
  activateEeConnectAction: () => void;
  activateNeedsKeyAction: () => void;
  advanceNeedsKeyQueue: () => void;
  confirmLspSetupSelection: () => void;
  dismissEeConnectCard: (snooze: boolean) => void;
  dismissLspSetupCard: (snooze: boolean) => void;
  eeConnectModeRef: RefObject<EeConnectCardMode>;
  eeConnectVisibleRef: RefObject<boolean>;
  lspSetupCursorRef: RefObject<number>;
  lspSetupModeRef: RefObject<LspSetupCardMode>;
  lspSetupSelectedRef: RefObject<ReadonlySet<string>>;
  lspSetupVisibleRef: RefObject<boolean>;
  needsKeyModeRef: RefObject<NeedsKeyCardMode>;
  needsKeyQueueRef: RefObject<MissingKeyServer[]>;
  setEeConnectError: Dispatch<SetStateAction<string | null>>;
  setEeConnectIndex: Dispatch<SetStateAction<number>>;
  setEeConnectMode: Dispatch<SetStateAction<EeConnectCardMode>>;
  setLspSetupCursor: Dispatch<SetStateAction<number>>;
  setLspSetupSelected: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setNeedsKeyError: Dispatch<SetStateAction<string | null>>;
  setNeedsKeyIndex: Dispatch<SetStateAction<number>>;
  setNeedsKeyMode: Dispatch<SetStateAction<NeedsKeyCardMode>>;
  submitEeConnectToken: () => void;
  submitNeedsKeyKey: () => void;
}

export function handleNeedsKeyCardKey(
  key: KeyEvent,
  ctx: SetupCardKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    activateNeedsKeyAction,
    advanceNeedsKeyQueue,
    needsKeyModeRef,
    needsKeyQueueRef,
    setNeedsKeyError,
    setNeedsKeyIndex,
    setNeedsKeyMode,
    submitNeedsKeyKey,
  } = ctx;
  if (needsKeyQueueRef.current.length > 0 && modalOwnsKeyboard(modalOwnerNow, "mcp-needs-key-card")) {
    const server = needsKeyQueueRef.current[0];
    const mode = needsKeyModeRef.current;
    if (mode === "validating") return; // swallow input while the key probe runs
    if (mode === "input") {
      if (isEscapeKey(key)) {
        setNeedsKeyMode("actions");
        setNeedsKeyError(null);
        return;
      }
      if (key.name === "return") {
        submitNeedsKeyKey(); // internally re-entry-guarded vs the textarea's own onSubmit
      }
      return; // typing goes to the focused textarea
    }
    if (isEscapeKey(key)) {
      advanceNeedsKeyQueue(); // snooze for this session
      return;
    }
    if (key.name === "up") {
      setNeedsKeyIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down") {
      const max = server ? buildNeedsKeyActions(server).length - 1 : 0;
      setNeedsKeyIndex((i) => Math.min(max, i + 1));
      return;
    }
    if (key.name === "return") {
      activateNeedsKeyAction();
      return;
    }
    return;
  }
  return PASS;
}

export function handleEeConnectCardKey(
  key: KeyEvent,
  ctx: SetupCardKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    activateEeConnectAction,
    dismissEeConnectCard,
    eeConnectModeRef,
    eeConnectVisibleRef,
    setEeConnectError,
    setEeConnectIndex,
    setEeConnectMode,
    submitEeConnectToken,
  } = ctx;
  if (eeConnectVisibleRef.current && modalOwnsKeyboard(modalOwnerNow, "ee-connect-card")) {
    const mode = eeConnectModeRef.current;
    if (mode === "validating") return; // swallow input while the probe runs
    if (mode === "input") {
      if (isEscapeKey(key)) {
        setEeConnectMode("actions");
        setEeConnectError(null);
        return;
      }
      if (key.name === "return") {
        submitEeConnectToken(); // internally re-entry-guarded vs the textarea's own onSubmit
      }
      return; // typing goes to the focused textarea
    }
    if (mode === "how") {
      if (isEscapeKey(key) || key.name === "return") {
        setEeConnectMode("actions");
      }
      return;
    }
    if (isEscapeKey(key)) {
      dismissEeConnectCard(true); // snooze — re-offered in a few sessions
      return;
    }
    if (key.name === "up") {
      setEeConnectIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down") {
      const max = buildEeConnectActions().length - 1;
      setEeConnectIndex((i) => Math.min(max, i + 1));
      return;
    }
    if (key.name === "return") {
      activateEeConnectAction();
      return;
    }
    return;
  }
  return PASS;
}

export function handleLspSetupCardKey(
  key: KeyEvent,
  ctx: SetupCardKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    confirmLspSetupSelection,
    dismissLspSetupCard,
    lspSetupCursorRef,
    lspSetupModeRef,
    lspSetupSelectedRef,
    lspSetupVisibleRef,
    setLspSetupCursor,
    setLspSetupSelected,
  } = ctx;
  if (lspSetupVisibleRef.current && modalOwnsKeyboard(modalOwnerNow, "lsp-setup-card")) {
    // Multi-select card: this branch must consume EVERY key (including
    // Space) so nothing falls through to the composer behind the modal.
    const mode = lspSetupModeRef.current;
    if (mode === "installing") return; // swallow input while installs run
    if (mode === "result") {
      if (isEscapeKey(key) || key.name === "return") {
        dismissLspSetupCard(false); // setup already recorded — no snooze
      }
      return;
    }
    if (isEscapeKey(key)) {
      dismissLspSetupCard(true); // snooze — re-offered in a few sessions
      return;
    }
    // Cursor moves write the ref SYNCHRONOUSLY (not just via the deferred
    // useEffect that mirrors state → ref). A fast Down+Space burst — a
    // real user, and the E2E driver — otherwise reads a stale cursor in the
    // Space branch below and toggles the wrong row, because React commits
    // the mirror effect only after this synchronous key handler returns.
    if (key.name === "up") {
      const next = Math.max(0, lspSetupCursorRef.current - 1);
      lspSetupCursorRef.current = next;
      setLspSetupCursor(next);
      return;
    }
    if (key.name === "down") {
      const max = buildLspSetupLanguages().length - 1;
      const next = Math.min(max, lspSetupCursorRef.current + 1);
      lspSetupCursorRef.current = next;
      setLspSetupCursor(next);
      return;
    }
    if (key.name === "space" || key.sequence === " ") {
      const lang = buildLspSetupLanguages()[lspSetupCursorRef.current];
      if (lang) {
        setLspSetupSelected((prev) => {
          const next = toggleLspLanguage(prev, lang.id);
          // Keep the ref in lock-step so an immediate Enter (confirm reads
          // lspSetupSelectedRef) installs exactly the visible selection.
          lspSetupSelectedRef.current = next;
          return next;
        });
      }
      return;
    }
    if (key.name === "return") {
      confirmLspSetupSelection();
      return;
    }
    return;
  }
  return PASS;
}
