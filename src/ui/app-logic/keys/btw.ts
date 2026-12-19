/**
 * keys/btw.ts — one job: handle keys while the /btw side-question overlay is open (Escape or Enter
 * dismisses it; every other key is swallowed).
 */
import type { KeyEvent } from "@opentui/core";
import { PASS } from "./pass.js";
import type { BtwState } from "../../components/btw-overlay.js";
import { isEscapeKey } from "../../utils/modal.js";

export interface BtwKeyCtx {
  btwState: BtwState | null;
  dismissBtw: () => void;
}

export function handleBtwKey(key: KeyEvent, ctx: BtwKeyCtx): typeof PASS | undefined {
  const { btwState, dismissBtw } = ctx;
  if (btwState) {
    if (isEscapeKey(key) || key.name === "return") {
      dismissBtw();
    }
    return;
  }
  return PASS;
}
