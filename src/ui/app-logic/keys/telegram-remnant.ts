/**
 * keys/telegram-remnant.ts — one job: handle keys for the removed Telegram feature's token and
 * pairing modals, unchanged. Part of the Telegram remnant (see hooks/use-telegram-remnant.ts); deleting it
 * is a separate behaviour-change follow-up.
 */
import type { KeyEvent } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { PASS } from "./pass.js";
import { modalOwnsKeyboard, type ModalSurfaceId } from "../../modal-focus.js";
import { isEscapeKey } from "../../utils/modal.js";

export interface TelegramRemnantKeyCtx {
  setShowTelegramPairModal: Dispatch<SetStateAction<boolean>>;
  setShowTelegramTokenModal: Dispatch<SetStateAction<boolean>>;
  setTelegramPairError: Dispatch<SetStateAction<string | null>>;
  setTelegramTokenError: Dispatch<SetStateAction<string | null>>;
  showTelegramPairModalRef: RefObject<boolean>;
  showTelegramTokenModalRef: RefObject<boolean>;
  submitTelegramPair: () => Promise<void>;
  submitTelegramToken: () => void;
}

export function handleTelegramTokenModalKey(
  key: KeyEvent,
  ctx: TelegramRemnantKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const { setShowTelegramTokenModal, setTelegramTokenError, showTelegramTokenModalRef, submitTelegramToken } = ctx;
  if (showTelegramTokenModalRef.current && modalOwnsKeyboard(modalOwnerNow, "telegram-token-modal")) {
    if (isEscapeKey(key)) {
      setShowTelegramTokenModal(false);
      setTelegramTokenError(null);
      return;
    }
    if (key.name === "return") {
      submitTelegramToken();
    }
    return;
  }
  return PASS;
}

export function handleTelegramPairModalKey(
  key: KeyEvent,
  ctx: TelegramRemnantKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const { setShowTelegramPairModal, setTelegramPairError, showTelegramPairModalRef, submitTelegramPair } = ctx;
  if (showTelegramPairModalRef.current && modalOwnsKeyboard(modalOwnerNow, "telegram-pair-modal")) {
    if (isEscapeKey(key)) {
      setShowTelegramPairModal(false);
      setTelegramPairError(null);
      return;
    }
    if (key.name === "return") {
      void submitTelegramPair();
    }
    return;
  }
  return PASS;
}
