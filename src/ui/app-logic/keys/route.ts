/**
 * keys/route.ts — one job: route one key press. Owns the order: the per-key live reads, the
 * pre-ownership global combos, modal keyboard ownership (resolved synchronously from the same flags the
 * handlers test), then each surface's handler in priority order, and finally the composer. A handler
 * returning anything but PASS ends routing.
 */
import type { KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import type { RefObject } from "react";
import { type ApprovalKeyCtx, handleApprovalKey } from "./approval.js";
import { type AskcardKeyCtx, handleAskcardKey, handleCouncilPreflightKey } from "./askcard.js";
import { type BtwKeyCtx, handleBtwKey } from "./btw.js";
import { type ComposerKeyCtx, handleComposerKey } from "./composer.js";
import {
  type GlobalComboKeyCtx,
  handleCouncilNavKey,
  handleCouncilViewKey,
  handleExperienceNoiseKey,
  handleRailToggleKey,
  handleScrollLockKey,
} from "./global-combos.js";
import { type HaltCardKeyCtx, handleHaltCardKey } from "./halt-card.js";
import { handleInitNewFormKey, type InitNewKeyCtx } from "./init-new.js";
import {
  handleApiKeyModalKey,
  handleConnectModalKey,
  handleJobsModalKey,
  handleMcpEditorKey,
  handleMcpModalKey,
  handleScheduleModalKey,
  handleSubagentEditorKey,
  handleSubagentsModalKey,
  handleUpdateModalKey,
  type ModalKeyCtx,
} from "./modals.js";
import { PASS } from "./pass.js";
import {
  handleModelPickerKey,
  handleSandboxPickerKey,
  handleSessionPickerKey,
  handleWalletPickerKey,
  type PickerKeyCtx,
} from "./pickers.js";
import { handlePlanQuestionsKey, type PlanQuestionsKeyCtx } from "./plan-questions.js";
import { handlePointToExistingKey, type PointToExistingKeyCtx } from "./point-to-existing.js";
import {
  handleEeConnectCardKey,
  handleLspSetupCardKey,
  handleNeedsKeyCardKey,
  type SetupCardKeyCtx,
} from "./setup-cards.js";
import { handleSlashMenuKey, type SlashMenuKeyCtx } from "./slash-menu.js";
import {
  handleTelegramPairModalKey,
  handleTelegramTokenModalKey,
  type TelegramRemnantKeyCtx,
} from "./telegram-remnant.js";
import type { InitNewFormState } from "../../components/init-new-form-card.js";
import type { PointToExistingFormState } from "../../components/point-to-existing-form-card.js";
import type { LiveRef } from "../../live-state.js";
import {
  collectOpenModalSurfaces,
  type ModalOpenOrder,
  modalOwnsKeyboard,
  reconcileModalOpenOrder,
  resolveModalKeyboardOwner,
} from "../../modal-focus.js";
import { pageWorkerApprovalPreview } from "../../modals/wallet-picker-modal.js";
import type { PaymentApprovalCard } from "../../types.js";
import { isEscapeKey } from "../../utils/modal.js";
import type { MissingKeyServer } from "../../../mcp/key-requirements";
import type { HaltChunk } from "../../../product-loop/types.js";
import type { CouncilQuestionData } from "../../../types/index";

export interface RouteKeyCtx {
  activeHaltCard: HaltChunk | null;
  eeConnectVisibleRef: RefObject<boolean>;
  initNewFormRef: LiveRef<InitNewFormState | null>;
  lspSetupVisibleRef: RefObject<boolean>;
  modalOpenOrderRef: RefObject<ModalOpenOrder>;
  needsKeyQueueRef: RefObject<MissingKeyServer[]>;
  pendingCouncilPreflight: {
    preflightId: string;
    problemStatement: string;
    constraints: string[];
    successCriteria: string[];
    scope: string;
    participants: Array<{ role: string; model: string }>;
    researchNeeded: boolean;
  } | null;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  pendingPaymentApprovalRef: LiveRef<PaymentApprovalCard | null>;
  pointToExistingForm: PointToExistingFormState | null;
  showAgentsEditorRef: RefObject<boolean>;
  showAgentsModalRef: RefObject<boolean>;
  showApiKeyModalRef: RefObject<boolean>;
  showConnectModalRef: RefObject<boolean>;
  showJobsModalRef: RefObject<boolean>;
  showMcpEditorRef: RefObject<boolean>;
  showMcpModalRef: RefObject<boolean>;
  showModelPicker: boolean;
  showPlanPanel: boolean;
  showSandboxPicker: boolean;
  showScheduleModalRef: RefObject<boolean>;
  showSessionPicker: boolean;
  showTelegramPairModalRef: RefObject<boolean>;
  showTelegramTokenModalRef: RefObject<boolean>;
  showUpdateModalRef: RefObject<boolean>;
  showWalletPicker: boolean;
  workerApprovalScrollRef: RefObject<ScrollBoxRenderable | null>;
}

/** Every binding a key press can reach: the router's own reads plus each handler's ctx. */
export type KeyCtx = RouteKeyCtx &
  ApprovalKeyCtx &
  AskcardKeyCtx &
  BtwKeyCtx &
  ComposerKeyCtx &
  GlobalComboKeyCtx &
  HaltCardKeyCtx &
  InitNewKeyCtx &
  ModalKeyCtx &
  PickerKeyCtx &
  PlanQuestionsKeyCtx &
  PointToExistingKeyCtx &
  SetupCardKeyCtx &
  SlashMenuKeyCtx &
  TelegramRemnantKeyCtx;

export function routeKey(key: KeyEvent, ctx: KeyCtx): void {
  const {
    activeHaltCard,
    eeConnectVisibleRef,
    initNewFormRef,
    lspSetupVisibleRef,
    modalOpenOrderRef,
    needsKeyQueueRef,
    pendingCouncilPreflight,
    pendingCouncilQuestionRef,
    pendingPaymentApprovalRef,
    pointToExistingForm,
    showAgentsEditorRef,
    showAgentsModalRef,
    showApiKeyModalRef,
    showConnectModalRef,
    showJobsModalRef,
    showMcpEditorRef,
    showMcpModalRef,
    showModelPicker,
    showPlanPanel,
    showSandboxPicker,
    showScheduleModalRef,
    showSessionPicker,
    showTelegramPairModalRef,
    showTelegramTokenModalRef,
    showUpdateModalRef,
    showWalletPicker,
    workerApprovalScrollRef,
  } = ctx;
  // The approval card is read from its live ref, never the closure: an
  // approve/deny must follow the row the user is on (see live-state.ts).
  const approvalCardNow = pendingPaymentApprovalRef.current;
  // Same for the init-new form: its pickers' Enter reads the live step/index.
  const initNewFormNow = initNewFormRef.current;
  if (handleExperienceNoiseKey(key, ctx) !== PASS) return;

  if (handleCouncilViewKey(key, ctx) !== PASS) return;

  if (handleRailToggleKey(key, ctx) !== PASS) return;

  if (handleCouncilNavKey(key, ctx) !== PASS) return;

  if (handleScrollLockKey(key, ctx, approvalCardNow) !== PASS) return;

  // --- Modal keyboard ownership (see src/ui/modal-focus.ts) -----------
  // Resolved synchronously here, not read off `modalKeyboardOwner`: a
  // harness key burst can land before React commits the render that
  // recomputed the memo, and the askcard branch below already reads
  // `pendingCouncilQuestionRef` for exactly that reason. Reconcile is
  // idempotent, so running it from both places is safe. The two can differ
  // for at most one render (ref nulled, state not yet committed); routing
  // always follows THIS resolution, and the published `focus` catches up on
  // the commit that removes the card anyway.
  // Flags mirror, expression for expression, the branch conditions below:
  // a ref where the branch reads a ref, state where it reads state. Without
  // that parity the guard and the branch it guards could disagree.
  const openModalSurfacesNow = collectOpenModalSurfaces({
    // `showPlanPanel` is exactly what the branch at the bottom tests; using
    // the same identifier (not a re-derivation from `activePlan`) keeps the
    // guard and the branch condition literally the same expression.
    planQuestions: showPlanPanel,
    paymentApproval: approvalCardNow !== null,
    haltCard: activeHaltCard !== null,
    initNewForm: initNewFormNow !== null,
    pointToExistingForm: pointToExistingForm !== null,
    askcard: pendingCouncilQuestionRef.current !== null,
    preflight: pendingCouncilPreflight !== null,
    apiKeyModal: showApiKeyModalRef.current,
    updateModal: showUpdateModalRef.current,
    mcpNeedsKeyCard: needsKeyQueueRef.current.length > 0,
    eeConnectCard: eeConnectVisibleRef.current && needsKeyQueueRef.current.length === 0,
    lspSetupCard: lspSetupVisibleRef.current && needsKeyQueueRef.current.length === 0 && !eeConnectVisibleRef.current,
    mcpModal: showMcpModalRef.current && !showMcpEditorRef.current,
    mcpEditor: showMcpEditorRef.current,
    scheduleModal: showScheduleModalRef.current,
    jobsModal: showJobsModalRef.current,
    subagentsModal: showAgentsModalRef.current && !showAgentsEditorRef.current,
    subagentEditor: showAgentsEditorRef.current,
    modelPicker: showModelPicker,
    sessionPicker: showSessionPicker,
    walletPicker: showWalletPicker,
    sandboxPicker: showSandboxPicker,
    connectModal: showConnectModalRef.current,
    telegramTokenModal: showTelegramTokenModalRef.current,
    telegramPairModal: showTelegramPairModalRef.current,
  });
  reconcileModalOpenOrder(modalOpenOrderRef.current, openModalSurfacesNow);
  const modalOwnerNow = resolveModalKeyboardOwner(modalOpenOrderRef.current, openModalSurfacesNow);
  if (
    approvalCardNow?.workerApproval &&
    modalOwnsKeyboard(modalOwnerNow, "payment-approval") &&
    !key.ctrl &&
    !key.meta &&
    pageWorkerApprovalPreview(key, workerApprovalScrollRef.current)
  )
    return;
  if (modalOwnerNow && isEscapeKey(key)) {
    key.preventDefault();
    key.stopPropagation();
  }

  if (handlePointToExistingKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleInitNewFormKey(key, ctx, initNewFormNow, modalOwnerNow) !== PASS) return;
  if (handleHaltCardKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleBtwKey(key, ctx) !== PASS) return;
  if (handleAskcardKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handlePlanQuestionsKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleUpdateModalKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleMcpEditorKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleSubagentEditorKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleMcpModalKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleScheduleModalKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleJobsModalKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleSubagentsModalKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleNeedsKeyCardKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleEeConnectCardKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleLspSetupCardKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleTelegramTokenModalKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleTelegramPairModalKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleConnectModalKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleApiKeyModalKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleSlashMenuKey(key, ctx) !== PASS) return;
  if (handleSessionPickerKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleModelPickerKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleApprovalKey(key, ctx, modalOwnerNow, approvalCardNow) !== PASS) return;
  if (handleCouncilPreflightKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleWalletPickerKey(key, ctx, modalOwnerNow) !== PASS) return;
  if (handleSandboxPickerKey(key, ctx, modalOwnerNow) !== PASS) return;

  handleComposerKey(key, ctx);
}
