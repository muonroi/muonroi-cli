/**
 * hooks/use-clipboard-mouse.ts — one job: copy the TUI selection to the host clipboard (with the brief
 * "Copied" banner and its timer) and route root mouse events (focus the active input, double-click
 * copy).
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { getCompactTuiSelectionText } from "../../terminal-selection-text";
import { copyTextToHostClipboard, readTextFromHostClipboard } from "../../../utils/host-clipboard";
import type { CliRenderer, TextareaRenderable } from "@opentui/core";
import { sanitizeSecretInput } from "../../utils/secret-input.js";
import type { EeConnectCardMode } from "../../modals/ee-connect-card.js";
import type { NeedsKeyCardMode } from "../../modals/mcp-needs-key-card.js";
import type { MissingKeyServer } from "../../../mcp/key-requirements.js";

export interface ClipboardMouseParams {
  apiKeyInputRef: RefObject<TextareaRenderable | null>;
  eeConnectInputRef: RefObject<TextareaRenderable | null>;
  eeConnectModeRef: RefObject<EeConnectCardMode>;
  eeConnectVisibleRef: RefObject<boolean>;
  inputRef: RefObject<TextareaRenderable | null>;
  needsKeyInputRef: RefObject<TextareaRenderable | null>;
  needsKeyModeRef: RefObject<NeedsKeyCardMode>;
  needsKeyQueueRef: RefObject<MissingKeyServer[]>;
  renderer: CliRenderer;
  setCopyFlashId: Dispatch<SetStateAction<number>>;
  showApiKeyModalRef: RefObject<boolean>;
}

export function useClipboardMouse(params: ClipboardMouseParams) {
  const {
    apiKeyInputRef,
    eeConnectInputRef,
    eeConnectModeRef,
    eeConnectVisibleRef,
    inputRef,
    needsKeyInputRef,
    needsKeyModeRef,
    needsKeyQueueRef,
    renderer,
    setCopyFlashId,
    showApiKeyModalRef,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const showCopyBanner = useCallback(() => {
    setCopyFlashId((n) => n + 1);
  }, []);

  /** Match OpenCode: OSC 52 + real OS clipboard; used from keyboard and root onMouseUp. */
  const copyTuiSelectionToHost = useCallback((): boolean => {
    if (!renderer.hasSelection) return false;
    const sel = renderer.getSelection();
    const text = sel ? getCompactTuiSelectionText(sel) : "";
    if (!text) return false;
    renderer.copyToClipboardOSC52(text);
    copyTextToHostClipboard(text);
    renderer.clearSelection();
    showCopyBanner();
    return true;
  }, [renderer, showCopyBanner]);

  // Double-click tracking: detect fast consecutive clicks at roughly the same
  // position and copy any terminal-level word selection (like Claude Code / Codex CLI).
  const lastClickRef = useRef<{ time: number; x: number; y: number }>({ time: 0, x: 0, y: 0 });

  // When a modal popup with a text input is open (MCP needs-key card, EE connect
  // card, or the API-key modal), that input must OWN focus: a mouse click
  // anywhere — or a bracketed paste that the composer intercepts — must route to
  // it, never fall through to the composer behind the modal. Reads refs (not
  // state) so it is stale-closure safe inside the mouse/paste callbacks. Returns
  // the active modal's input renderable, or null when the composer is the
  // legitimate focus target. (`apiKeyPrompt` is a non-textarea credential prompt
  // whose paste is already special-cased in handlePaste and is focus-independent.)
  // biome-ignore lint/correctness/useExhaustiveDependencies: eeConnectInputRef, eeConnectVisibleRef, needsKeyQueueRef, needsKeyModeRef, eeConnectModeRef, needsKeyInputRef are stable setter/ref/callback from useSetupCardsState; deps kept byte-identical (hook-contract test)
  const getActiveModalInput = useCallback((): TextareaRenderable | null => {
    if (needsKeyQueueRef.current.length > 0 && needsKeyModeRef.current === "input") return needsKeyInputRef.current;
    if (eeConnectVisibleRef.current && eeConnectModeRef.current === "input") return eeConnectInputRef.current;
    if (showApiKeyModalRef.current) return apiKeyInputRef.current;
    return null;
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const handleRootMouseUp = useCallback(
    (event?: { button?: number; type?: string; x?: number; y?: number }) => {
      // Right-click semantics:
      //   - With selection → copy (same as left).
      //   - Without selection → paste clipboard text into the input buffer.
      // Left/middle-click keep the prior copy-on-release-with-selection behavior.
      const isRightClick = event?.button === 2;
      if (isRightClick) {
        const copied = copyTuiSelectionToHost();
        if (!copied) {
          // Route a right-click paste into the open modal input (secret →
          // sanitize to strip newlines) rather than the composer behind it.
          const modalInput = getActiveModalInput();
          const ta = modalInput ?? inputRef.current;
          const raw = readTextFromHostClipboard();
          const text = modalInput ? sanitizeSecretInput(raw) : raw;
          if (ta && text) {
            const current = ta.plainText || "";
            const insertAt = typeof ta.cursorOffset === "number" ? ta.cursorOffset : current.length;
            const next = current.slice(0, insertAt) + text + current.slice(insertAt);
            ta.setText(next);
            try {
              ta.cursorOffset = insertAt + text.length;
            } catch {
              /* noop */
            }
          }
        }
        (getActiveModalInput() ?? inputRef.current)?.focus();
        return;
      }

      // Double-click detection: left-click within 400ms and within 5 cells of last click
      const now = Date.now();
      const ex = event?.x ?? -1;
      const ey = event?.y ?? -1;
      const last = lastClickRef.current;
      const isDoubleClick = now - last.time < 400 && Math.abs(ex - last.x) <= 5 && Math.abs(ey - last.y) <= 5;
      lastClickRef.current = { time: now, x: ex, y: ey };

      if (isDoubleClick) {
        // On double-click, the terminal emulator may select the word under cursor.
        // Give the terminal a tick to populate the selection, then copy.
        setTimeout(() => {
          copyTuiSelectionToHost();
        }, 10);
      } else {
        copyTuiSelectionToHost();
      }
      // Never steal focus back to the composer while a modal input is open —
      // re-assert the modal input so typing/paste stay inside it.
      (getActiveModalInput() ?? inputRef.current)?.focus();
    },
    [copyTuiSelectionToHost, getActiveModalInput],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const handleRootMouseDown = useCallback(() => {
    setTimeout(() => (getActiveModalInput() ?? inputRef.current)?.focus(), 0);
  }, [getActiveModalInput]);
  return { showCopyBanner, copyTuiSelectionToHost, getActiveModalInput, handleRootMouseUp, handleRootMouseDown };
}

export interface CopyFlashTimerParams {
  copyFlashId: number;
  setCopyFlashId: Dispatch<SetStateAction<number>>;
}

export function useCopyFlashTimer(params: CopyFlashTimerParams) {
  const { copyFlashId, setCopyFlashId } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    if (copyFlashId === 0) return;
    const id = setTimeout(() => setCopyFlashId(0), 2000);
    return () => clearTimeout(id);
  }, [copyFlashId]);
}
