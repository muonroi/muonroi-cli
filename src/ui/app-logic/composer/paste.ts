/**
 * composer/paste.ts — one job: turn a paste event into composer input: route it to an open modal's
 * input or the API-key prompt, attach a pasted image path, or collapse a multi-line paste into a paste-block
 * token.
 */
import { decodePasteBytes, type PasteEvent, type TextareaRenderable } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { ApiKeyPromptState } from "../../modals/model-picker-modal.js";
import type { PasteBlock } from "../../types.js";
import { getPasteBlockToken } from "../../utils/composer-tokens.js";
import { sanitizeSecretInput } from "../../utils/secret-input.js";

export interface PasteCtx {
  apiKeyPrompt: ApiKeyPromptState | null;
  getActiveModalInput: () => TextareaRenderable | null;
  inputRef: RefObject<TextareaRenderable | null>;
  pasteBlocksRef: RefObject<PasteBlock[]>;
  pasteCounterRef: RefObject<number>;
  replacePasteBlocks: (next: PasteBlock[]) => void;
  setApiKeyPrompt: Dispatch<SetStateAction<ApiKeyPromptState | null>>;
}

export function handleComposerPaste(event: PasteEvent, ctx: PasteCtx): void {
  const {
    apiKeyPrompt,
    getActiveModalInput,
    inputRef,
    pasteBlocksRef,
    pasteCounterRef,
    replacePasteBlocks,
    setApiKeyPrompt,
  } = ctx;
  // A credential prompt steals paste so the secret lands in the right
  // field instead of the composer. API keys are single-line, so without
  // this they hit the `lineCount < 2` early-return below and vanish.
  if (apiKeyPrompt) {
    event.preventDefault();
    const pasted = sanitizeSecretInput(decodePasteBytes(event.bytes));
    if (pasted)
      setApiKeyPrompt((s) =>
        s && s.step !== "scope" && !s.saving ? { ...s, value: s.value + pasted, error: null } : s,
      );
    return;
  }

  // A modal card input (MCP needs-key / EE connect / API-key modal) owns
  // paste while open. The composer's onPaste still fires here if a prior
  // mouse click left the composer focused, so route the sanitized secret to
  // the modal input by ref (focus-independent) instead of the chat box.
  const modalInput = getActiveModalInput();
  if (modalInput) {
    event.preventDefault();
    const pasted = sanitizeSecretInput(decodePasteBytes(event.bytes));
    if (pasted) modalInput.insertText(pasted);
    return;
  }

  const text = decodePasteBytes(event.bytes);
  const trimmed = text.trim();
  const imageExts = /\.(png|jpe?g|gif|webp|svg|bmp|ico|tiff?)$/i;
  if (imageExts.test(trimmed) && !trimmed.includes("\n")) {
    event.preventDefault();
    const id = ++pasteCounterRef.current;
    const block = { id, content: trimmed, lines: 1, isImage: true } satisfies PasteBlock;
    replacePasteBlocks([...pasteBlocksRef.current, block]);
    inputRef.current?.insertText(getPasteBlockToken(block));
    return;
  }
  const lineCount = text.split("\n").length;
  if (lineCount < 2) return;
  event.preventDefault();
  const id = ++pasteCounterRef.current;
  const block = { id, content: text, lines: lineCount } satisfies PasteBlock;
  replacePasteBlocks([...pasteBlocksRef.current, block]);
  inputRef.current?.insertText(getPasteBlockToken(block));
}
