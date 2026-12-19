/**
 * keys/composer.ts — one job: handle the keys that reach the composer once no surface owns them:
 * Escape-to-interrupt, recalling a queued message, opening the slash menu, external editor and clipboard
 * combos, typeahead, Tab completion and input-history navigation.
 */
import type { KeyEvent, TextareaRenderable } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { PASS } from "./pass.js";
import { findLastCollapsibleIndex } from "../../components/message-view.js";
import type { TypeaheadState } from "../../hooks/useTypeahead.js";
import type { PasteBlock, QueuedMessage } from "../../types.js";
import { getPasteBlockToken } from "../../utils/composer-tokens.js";
import { isEscapeKey } from "../../utils/modal.js";
import type { ChatEntry } from "../../../types/index";
import { readClipboardImage } from "../../../utils/clipboard-image";

export interface ComposerKeyCtx {
  copyTuiSelectionToHost: () => boolean;
  cycleMode: () => void;
  handleExit: () => void;
  historyDraftRef: RefObject<string>;
  historyIndexRef: RefObject<number>;
  inputHistoryRef: RefObject<string[]>;
  inputRef: RefObject<TextareaRenderable | null>;
  interruptActiveRun: (key?: KeyEvent) => boolean;
  isProcessing: boolean;
  isProcessingRef: RefObject<boolean>;
  messages: ChatEntry[];
  pasteBlocksRef: RefObject<PasteBlock[]>;
  pasteCounterRef: RefObject<number>;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  replacePasteBlocks: (next: PasteBlock[]) => void;
  setExpandedMessages: Dispatch<SetStateAction<Set<number>>>;
  setQueuedMessages: Dispatch<SetStateAction<string[]>>;
  setShowSlashMenuSync: (v: boolean | ((prev: boolean) => boolean)) => void;
  setSlashMenuIndex: Dispatch<SetStateAction<number>>;
  setSlashSearchQuery: Dispatch<SetStateAction<string>>;
  typeaheadRef: RefObject<TypeaheadState>;
}

export function handleComposerKey(key: KeyEvent, ctx: ComposerKeyCtx): typeof PASS | undefined {
  const {
    copyTuiSelectionToHost,
    cycleMode,
    handleExit,
    historyDraftRef,
    historyIndexRef,
    inputHistoryRef,
    inputRef,
    interruptActiveRun,
    isProcessing,
    isProcessingRef,
    messages,
    pasteBlocksRef,
    pasteCounterRef,
    queuedMessagesRef,
    replacePasteBlocks,
    setExpandedMessages,
    setQueuedMessages,
    setShowSlashMenuSync,
    setSlashMenuIndex,
    setSlashSearchQuery,
    typeaheadRef,
  } = ctx;
  if (isEscapeKey(key) && interruptActiveRun(key)) {
    return;
  }

  // ↑ arrow while processing with queue → pop last queued message into input for editing
  if (key.name === "up" && isProcessingRef.current && queuedMessagesRef.current.length > 0) {
    const popped = queuedMessagesRef.current.pop()!;
    setQueuedMessages(queuedMessagesRef.current.map((msg) => msg.displayText));
    inputRef.current?.clear();
    inputRef.current?.insertText(popped.displayText);
    key.preventDefault();
    key.stopPropagation();
    return;
  }

  // No forced modal on keystroke when unauthenticated — the user can type
  // freely; the provider picker opens on send instead (see handleSubmit).
  if (key.sequence === "/" && !isProcessing) {
    const text = inputRef.current?.plainText || "";
    if (!text.trim()) {
      setShowSlashMenuSync(true);
      setSlashMenuIndex(0);
      setSlashSearchQuery("");
      // Mirror the leading "/" into the input field so the cursor stays
      // visible to the user. Without this, the textarea is unfocused and
      // the menu's filter keystrokes happen "invisibly".
      inputRef.current?.clear();
      inputRef.current?.insertText("/");
      key.preventDefault?.();
      return;
    }
  }

  if (key.name === "e" && key.ctrl) {
    // Toggle the NEWEST entry that actually renders a "ctrl+e" affordance —
    // long user text, collapsed model narration, chain-of-thought, or a done
    // tool group. Targeting only the last *user* message meant the key did
    // nothing for every other affordance that advertises it.
    const idx = findLastCollapsibleIndex(messages);
    if (idx >= 0) {
      setExpandedMessages((prev) => {
        const next = new Set(prev);
        if (next.has(idx)) next.delete(idx);
        else next.add(idx);
        return next;
      });
    }
    return;
  }
  if (key.name === "c" && key.ctrl && key.shift) {
    if (copyTuiSelectionToHost()) {
      key.preventDefault();
      key.stopPropagation();
    }
    return;
  }
  if (key.name === "y" && key.ctrl && copyTuiSelectionToHost()) {
    key.preventDefault();
    key.stopPropagation();
    return;
  }
  // ⌘C: Kitty / iTerm report Command as `super`; some setups use `meta` instead.
  if (key.name === "c" && !key.ctrl && (key.meta || key.super)) {
    if (copyTuiSelectionToHost()) {
      key.preventDefault();
      key.stopPropagation();
      return;
    }
  }
  // Alt+V: paste image from clipboard (like Claude Code / Codex / Gemini CLI)
  if (key.name === "v" && (key.meta || key.option)) {
    const clip = readClipboardImage();
    if (clip) {
      const id = ++pasteCounterRef.current;
      const block = {
        id,
        content: `__clipboard_image_${id}__`,
        lines: 1,
        isImage: true,
        clipboardBase64: clip.base64,
        clipboardMediaType: clip.mediaType,
      } satisfies PasteBlock;
      replacePasteBlocks([...pasteBlocksRef.current, block]);
      inputRef.current?.insertText(getPasteBlockToken(block));
    }
    key.preventDefault();
    key.stopPropagation();
    return;
  }
  if (key.name === "c" && key.ctrl) {
    if (copyTuiSelectionToHost()) {
      key.preventDefault();
      key.stopPropagation();
      return;
    }
    const text = inputRef.current?.plainText || "";
    if (text.trim()) {
      inputRef.current?.clear();
      replacePasteBlocks([]);
    } else {
      handleExit();
    }
    return;
  }
  if (typeaheadRef.current.visible) {
    if (key.name === "up") {
      typeaheadRef.current.navigateUp();
      return;
    }
    if (key.name === "down") {
      typeaheadRef.current.navigateDown();
      return;
    }
    if (key.name === "tab" || key.name === "return") {
      key.preventDefault();
      key.stopPropagation();
      typeaheadRef.current.accept();
      return;
    }
    if (isEscapeKey(key)) {
      typeaheadRef.current.dismiss();
      return;
    }
  }
  if (key.name === "tab" && !isProcessing) {
    cycleMode();
    return;
  }
  // Per-session input history: ArrowUp/ArrowDown navigate previously
  // submitted prompts only when the cursor sits at the end of the buffer.
  // If the cursor is mid-text the keys fall through so the textarea can
  // move the caret between lines while editing a recalled prompt.
  if ((key.name === "up" || key.name === "down") && !key.ctrl && !key.meta) {
    const ta = inputRef.current;
    if (!ta) return;
    const hist = inputHistoryRef.current;
    if (hist.length === 0) return;
    const browsing = historyIndexRef.current !== -1;
    const buffer = ta.plainText || "";
    const caret = typeof ta.cursorOffset === "number" ? ta.cursorOffset : buffer.length;
    if (caret !== buffer.length) return;
    if (key.name === "up") {
      if (!browsing) {
        historyDraftRef.current = buffer;
        historyIndexRef.current = hist.length - 1;
      } else if (historyIndexRef.current > 0) {
        historyIndexRef.current -= 1;
      } else {
        key.preventDefault();
        key.stopPropagation();
        return;
      }
      const entry = hist[historyIndexRef.current] ?? "";
      ta.setText(entry);
      try {
        ta.cursorOffset = entry.length;
      } catch {
        /* opentui versions vary */
      }
      key.preventDefault();
      key.stopPropagation();
      return;
    }
    if (key.name === "down") {
      if (!browsing) return;
      if (historyIndexRef.current < hist.length - 1) {
        historyIndexRef.current += 1;
        const entry = hist[historyIndexRef.current] ?? "";
        ta.setText(entry);
        try {
          ta.cursorOffset = entry.length;
        } catch {
          /* noop */
        }
      } else {
        historyIndexRef.current = -1;
        const draft = historyDraftRef.current;
        historyDraftRef.current = "";
        ta.setText(draft);
        try {
          ta.cursorOffset = draft.length;
        } catch {
          /* noop */
        }
      }
      key.preventDefault();
      key.stopPropagation();
      return;
    }
  }
  return PASS;
}
