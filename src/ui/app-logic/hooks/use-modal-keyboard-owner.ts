/**
 * hooks/use-modal-keyboard-owner.ts — one job: decide whether the prompt is blocked and which open modal owns
 * the keyboard (the most recently opened), and publish it to modalKeyboardOwnerRef.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useMemo, useRef, type RefObject } from "react";
import {
  collectOpenModalSurfaces,
  createModalOpenOrder,
  reconcileModalOpenOrder,
  resolveModalKeyboardOwner,
  type ModalSurfaceId,
} from "../../modal-focus.js";
import type { HaltChunk } from "../../../product-loop/types.js";
import type { CouncilQuestionData, Plan } from "../../../types/index.js";
import type { InitNewFormState } from "../../components/init-new-form-card.js";
import type { MissingKeyServer } from "../../../mcp/key-requirements.js";
import type { PaymentApprovalCard } from "../../types.js";
import type { PointToExistingFormState } from "../../components/point-to-existing-form-card.js";

export interface ModalKeyboardOwnerParams {
  activeHaltCard: HaltChunk | null;
  activePlan: Plan | null;
  eeConnectVisible: boolean;
  initNewForm: InitNewFormState | null;
  lspSetupVisible: boolean;
  modalKeyboardOwnerRef: RefObject<ModalSurfaceId | null>;
  needsKeyQueue: MissingKeyServer[];
  pendingCouncilPreflight: {
    preflightId: string;
    problemStatement: string;
    constraints: string[];
    successCriteria: string[];
    scope: string;
    participants: { role: string; model: string }[];
    researchNeeded: boolean;
  } | null;
  pendingCouncilQuestion: CouncilQuestionData | null;
  pendingPaymentApproval: PaymentApprovalCard | null;
  pointToExistingForm: PointToExistingFormState | null;
  showAgentsEditor: boolean;
  showAgentsModal: boolean;
  showApiKeyModal: boolean;
  showConnectModal: boolean;
  showJobsModal: boolean;
  showMcpEditor: boolean;
  showMcpModal: boolean;
  showModelPicker: boolean;
  showSandboxPicker: boolean;
  showScheduleModal: boolean;
  showSessionPicker: boolean;
  showTelegramPairModal: boolean;
  showTelegramTokenModal: boolean;
  showUpdateModal: boolean;
  showWalletPicker: boolean;
}

export function useModalKeyboardOwner(params: ModalKeyboardOwnerParams) {
  const {
    activeHaltCard,
    activePlan,
    eeConnectVisible,
    initNewForm,
    lspSetupVisible,
    modalKeyboardOwnerRef,
    needsKeyQueue,
    pendingCouncilPreflight,
    pendingCouncilQuestion,
    pendingPaymentApproval,
    pointToExistingForm,
    showAgentsEditor,
    showAgentsModal,
    showApiKeyModal,
    showConnectModal,
    showJobsModal,
    showMcpEditor,
    showMcpModal,
    showModelPicker,
    showSandboxPicker,
    showScheduleModal,
    showSessionPicker,
    showTelegramPairModal,
    showTelegramTokenModal,
    showUpdateModal,
    showWalletPicker,
  } = params;
  const blockPrompt =
    showConnectModal ||
    showTelegramTokenModal ||
    showTelegramPairModal ||
    needsKeyQueue.length > 0 ||
    eeConnectVisible ||
    lspSetupVisible ||
    showMcpModal ||
    showSandboxPicker ||
    showSessionPicker ||
    showWalletPicker ||
    !!pendingPaymentApproval ||
    showScheduleModal ||
    showJobsModal ||
    showAgentsModal ||
    showAgentsEditor ||
    showUpdateModal ||
    // Overlay forms — when these are up the composer textarea must NOT capture
    // Enter, otherwise PromptBox.onSubmit fires first and swallows the key
    // before the global useKeyboard handler can route it to the overlay's
    // own Enter handler (halt-card → init-new, init-new step transitions,
    // point-to-existing path validation).
    activeHaltCard !== null ||
    initNewForm !== null ||
    pointToExistingForm !== null;

  // --- Modal keyboard ownership ------------------------------------------
  // Exactly one open modal owns the keyboard: the most recently opened one.
  // The SAME resolution feeds (a) the `handleKey` branch guards below and
  // (b) the `focused` prop each card renders, so the `focus` flag published in
  // the semantic tree can never disagree with where the keys actually go.
  // See src/ui/modal-focus.ts for the measurement this fixes.
  const modalOpenOrderRef = useRef(createModalOpenOrder());
  const modalKeyboardOwner = useMemo<ModalSurfaceId | null>(() => {
    // Flags mirror the RENDER conditions in app.tsx (1787-2291) exactly: only a
    // card that is actually rendered can carry the published `focus` flag, so a
    // surface hidden by a sibling condition (`showMcpModal && !showMcpEditor`)
    // must not be counted open here.
    const open = collectOpenModalSurfaces({
      planQuestions: !!activePlan?.questions?.length,
      paymentApproval: pendingPaymentApproval !== null,
      haltCard: activeHaltCard !== null,
      initNewForm: initNewForm !== null,
      pointToExistingForm: pointToExistingForm !== null,
      askcard: pendingCouncilQuestion !== null,
      preflight: pendingCouncilPreflight !== null,
      apiKeyModal: showApiKeyModal,
      // `setShowUpdateModal(true)` only ever runs after `setUpdateInfo(result)`
      // in the same `.then` (:3702, :3709, :3713), so `showUpdateModal` implies
      // the `updateInfo` half of app.tsx's render condition.
      updateModal: showUpdateModal,
      mcpNeedsKeyCard: needsKeyQueue.length > 0,
      eeConnectCard: eeConnectVisible && needsKeyQueue.length === 0,
      lspSetupCard: lspSetupVisible && needsKeyQueue.length === 0 && !eeConnectVisible,
      mcpModal: showMcpModal && !showMcpEditor,
      mcpEditor: showMcpEditor,
      scheduleModal: showScheduleModal,
      jobsModal: showJobsModal,
      subagentsModal: showAgentsModal && !showAgentsEditor,
      subagentEditor: showAgentsEditor,
      modelPicker: showModelPicker,
      sessionPicker: showSessionPicker,
      walletPicker: showWalletPicker,
      sandboxPicker: showSandboxPicker,
      connectModal: showConnectModal,
      telegramTokenModal: showTelegramTokenModal,
      telegramPairModal: showTelegramPairModal,
    });
    reconcileModalOpenOrder(modalOpenOrderRef.current, open);
    return resolveModalKeyboardOwner(modalOpenOrderRef.current, open);
  }, [
    activeHaltCard,
    initNewForm,
    pointToExistingForm,
    pendingCouncilQuestion,
    pendingCouncilPreflight,
    activePlan,
    pendingPaymentApproval,
    showApiKeyModal,
    showUpdateModal,
    needsKeyQueue,
    eeConnectVisible,
    lspSetupVisible,
    showMcpModal,
    showMcpEditor,
    showScheduleModal,
    showJobsModal,
    showAgentsModal,
    showAgentsEditor,
    showModelPicker,
    showSessionPicker,
    showWalletPicker,
    showSandboxPicker,
    showConnectModal,
    showTelegramTokenModal,
    showTelegramPairModal,
  ]);

  modalKeyboardOwnerRef.current = modalKeyboardOwner;
  return { blockPrompt, modalOpenOrderRef, modalKeyboardOwner };
}
