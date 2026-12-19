/**
 * keys/slash-menu.ts — one job: handle keys while the slash-command menu is open (navigate,
 * filter by typing, complete with Tab, run the selection with Enter, close with Escape).
 */
import type { KeyEvent, TextareaRenderable } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { PASS } from "./pass.js";
import { resolveLiveSlashSelection, type SlashMenuItem } from "../../slash/menu-items.js";
import { isEscapeKey } from "../../utils/modal.js";

export interface SlashMenuKeyCtx {
  filteredSlashItems: SlashMenuItem[];
  handleSlashMenuSelect: (item: SlashMenuItem) => true | undefined;
  inputRef: RefObject<TextareaRenderable | null>;
  setShowSlashMenuSync: (v: boolean | ((prev: boolean) => boolean)) => void;
  setSlashMenuIndex: Dispatch<SetStateAction<number>>;
  setSlashSearchQuery: Dispatch<SetStateAction<string>>;
  showSlashMenuRef: RefObject<boolean>;
  slashMenuIndex: number;
  slashSearchQuery: string;
}

export function handleSlashMenuKey(key: KeyEvent, ctx: SlashMenuKeyCtx): typeof PASS | undefined {
  const {
    filteredSlashItems,
    handleSlashMenuSelect,
    inputRef,
    setShowSlashMenuSync,
    setSlashMenuIndex,
    setSlashSearchQuery,
    showSlashMenuRef,
    slashMenuIndex,
    slashSearchQuery,
  } = ctx;
  if (showSlashMenuRef.current) {
    if (isEscapeKey(key)) {
      setShowSlashMenuSync(false);
      setSlashSearchQuery("");
      inputRef.current?.clear();
      key.preventDefault?.();
      return;
    }
    if (key.name === "up") {
      setSlashMenuIndex((i) => Math.max(0, i - 1));
      key.preventDefault?.();
      return;
    }
    if (key.name === "down") {
      if (filteredSlashItems.length > 0) setSlashMenuIndex((i) => Math.min(filteredSlashItems.length - 1, i + 1));
      key.preventDefault?.();
      return;
    }
    if (key.name === "return") {
      // Safety: when the user has already typed args after the slash
      // command (e.g. "/ideal --force-council <topic>"), pressing Enter
      // must dispatch the composer text — NOT trigger the currently
      // selected menu item. Previously this defaulted to "/exit" and
      // killed the CLI on power-user enter-after-args flows.
      // Detect args: any non-leading whitespace in the composer text
      // means the user has moved past the bare command.
      const composerText = inputRef.current?.plainText ?? "";
      const hasArgsAfterSlashCommand = /^\s*\/\S+\s+\S/.test(composerText);
      if (hasArgsAfterSlashCommand) {
        setShowSlashMenuSync(false);
        setSlashSearchQuery("");
        // Do NOT call key.preventDefault() — textarea must receive Enter
        // so the typed command (with args) is submitted normally.
        return;
      }

      // Resolve against the LIVE composer text, not this render's menu
      // state: "/exit"+Enter in one input batch otherwise ran item 0 of
      // the unfiltered list (/permissions). See resolveLiveSlashSelection.
      const live = resolveLiveSlashSelection(composerText, {
        query: slashSearchQuery,
        items: filteredSlashItems,
        index: slashMenuIndex,
      });
      const item = live.items[live.index];
      if (item) {
        handleSlashMenuSelect(item);
        setSlashSearchQuery("");
        key.preventDefault?.();
      } else {
        // No items match the current filter — close the menu and let
        // Enter fall through to the textarea's submit handler so the
        // typed command (e.g. "/council <topic>") is submitted as-is.
        setShowSlashMenuSync(false);
        setSlashSearchQuery("");
        // Do NOT call key.preventDefault() — textarea must receive Enter.
      }
      return;
    }
    if (key.name === "tab") {
      // Autocomplete: fill the input with "/<id> " and close the menu so
      // the user can keep typing message text (e.g. /ideate Tab <prompt>).
      // Same stale-closure hazard as Enter — resolve from the live text.
      const live = resolveLiveSlashSelection(inputRef.current?.plainText ?? "", {
        query: slashSearchQuery,
        items: filteredSlashItems,
        index: slashMenuIndex,
      });
      const item = live.items[live.index];
      if (item) {
        const completion = `/${item.id} `;
        setShowSlashMenuSync(false);
        setSlashSearchQuery("");
        const ta = inputRef.current;
        if (ta) {
          const _tabDebug = process.env.MUONROI_DEBUG_TAB === "1";
          if (_tabDebug) {
            process.stderr.write(
              `[tab-debug] before-clear: ${JSON.stringify({ filteredItems: filteredSlashItems.map((x) => x.id), slashMenuIndex, currentText: ta.plainText })}
  `,
            );
          }
          ta.clear?.();
          ta.insertText?.(completion);
          if (_tabDebug) {
            process.stderr.write(
              `[tab-debug] after-insertText: ${JSON.stringify({ textBeingInserted: completion, postInsertText: ta.plainText })}
  `,
            );
          }
          try {
            ta.cursorOffset = completion.length;
          } catch {
            /* opentui versions vary */
          }
          // Re-focus the textarea so subsequent keystrokes land in the
          // input (clear/insertText can drop OpenTUI's internal focus).
          let _focusErr: unknown = null;
          try {
            (ta as unknown as { focus?: () => void }).focus?.();
          } catch (err) {
            _focusErr = err;
          }
          if (_tabDebug) {
            const focused = (ta as unknown as { _focused?: boolean })._focused;
            process.stderr.write(
              `[tab-debug] after-focus: ${JSON.stringify({ focused: focused ?? null, postFocusText: ta.plainText, focusError: _focusErr ? String(_focusErr) : null })}
  `,
            );
          }
        }
      }
      key.preventDefault?.();
      key.stopPropagation?.();
      return;
    }
    if (key.name === "backspace") {
      // Textarea is focused and handles the actual deletion. We only mirror
      // the resulting state into slashSearchQuery, and close the overlay
      // when the predicted next text no longer starts with "/".
      const predicted = slashSearchQuery.length > 0 ? slashSearchQuery.slice(0, -1) : "";
      setSlashSearchQuery(predicted);
      setSlashMenuIndex(0);
      // If the query is already empty, the next backspace will eat the
      // leading "/" — close the menu so the user is back to free typing.
      if (slashSearchQuery.length === 0) {
        setShowSlashMenuSync(false);
      }
      return;
    }
    if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
      // Textarea is focused — let it insert the character natively. We
      // only sync the search query so the menu filter stays accurate.
      // No preventDefault, no insertText: that combination caused the
      // "/iideall" duplication AND the focus-loss feeling because the
      // textarea was previously unfocused.
      setSlashSearchQuery((q) => q + key.sequence);
      setSlashMenuIndex(0);
      return;
    }
    return;
  }
  return PASS;
}
