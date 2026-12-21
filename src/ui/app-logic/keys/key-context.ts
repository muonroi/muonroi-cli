/** Project the captured hook results into exactly the fields consumed by the keyboard handlers. */
import type { AppProps } from "../../types.js";
import type { KeyCtx } from "./route.js";

import type { useModelCredentials } from "../hooks/use-model-credentials.js";
import type { useSandboxWalletState } from "../hooks/use-sandbox-wallet-state.js";
import type { useApprovalQueue } from "../hooks/use-approval-queue.js";
import type { useCouncilViewState } from "../hooks/use-council-view-state.js";
import type { useCouncilRoundsState } from "../hooks/use-council-view-state.js";
import type { useIdealRecoveryState } from "../hooks/use-ideal-recovery.js";
import type { useTurnSessionState } from "../hooks/use-turn-session-state.js";
import type { useComposerState } from "../hooks/use-composer-state.js";
import type { useScrollLockActions } from "../hooks/use-scroll-lock.js";
import type { useTelegramRemnantState } from "../hooks/use-telegram-remnant.js";
import type { useSetupCardsState } from "../hooks/use-setup-cards.js";
import type { useMcpEditor } from "../../hooks/use-mcp-editor.js";
import type { useSetupCardsWiring } from "../hooks/use-setup-cards.js";
import type { useAgentEditor } from "../../hooks/use-agent-editor.js";
import type { useViewSelectors } from "../hooks/use-view-selectors.js";
import type { useProviderActions } from "../hooks/use-provider-actions.js";
import type { useModalActions } from "../hooks/use-modal-actions.js";
import type { useBackgroundJobs } from "../hooks/use-background-jobs.js";
import type { useModalEditorActions } from "../hooks/use-modal-editor-actions.js";
import type { usePlanPanel } from "../hooks/use-plan-panel.js";

export interface KeyRoutingParams
  extends Pick<
    KeyCtx,
    | "activeTurnRef"
    | "agent"
    | "agentRuntime"
    | "applySandboxMode"
    | "applySandboxSettings"
    | "beginTelegramFromConnect"
    | "clearInterCardHeartbeat"
    | "closeApiKeyModal"
    | "closeApprovalEvent"
    | "copyTuiSelectionToHost"
    | "cycleMode"
    | "handleCommand"
    | "handleExit"
    | "handleSlashMenuSelect"
    | "interruptActiveRun"
    | "isProcessing"
    | "isProcessingRef"
    | "lastIdealIdeaRef"
    | "messages"
    | "modalOpenOrderRef"
    | "onRelaunch"
    | "originalIdealPromptRef"
    | "pointToExistingForm"
    | "processMessageRef"
    | "pushToast"
    | "queuedMessagesRef"
    | "replacePasteBlocks"
    | "runScaffoldAttempt"
    | "runUpdateFromUi"
    | "scrollRef"
    | "setCouncilProgress"
    | "setMessages"
    | "setPointToExistingForm"
    | "setQueuedMessages"
    | "setRailVisible"
    | "setShowUpdateModal"
    | "settleToolApproval"
    | "showAgentsEditorRef"
    | "showAgentsModalRef"
    | "showApiKeyModalRef"
    | "showMcpEditorRef"
    | "showMcpModalRef"
    | "showScheduleModalRef"
    | "showUpdateModalRef"
    | "startInterCardHeartbeat"
    | "submitApiKey"
    | "submitTelegramPair"
    | "submitTelegramToken"
    | "typeaheadRef"
  > {
  modelCredentials: ReturnType<typeof useModelCredentials>;
  sandboxWalletState: ReturnType<typeof useSandboxWalletState>;
  approvalQueue: ReturnType<typeof useApprovalQueue>;
  councilViewState: ReturnType<typeof useCouncilViewState>;
  councilRoundsState: ReturnType<typeof useCouncilRoundsState>;
  idealRecoveryState: ReturnType<typeof useIdealRecoveryState>;
  turnSessionState: ReturnType<typeof useTurnSessionState>;
  composerState: ReturnType<typeof useComposerState>;
  scrollLockActions: ReturnType<typeof useScrollLockActions>;
  telegramRemnantState: ReturnType<typeof useTelegramRemnantState>;
  setupCardsState: ReturnType<typeof useSetupCardsState>;
  mcpEditor: ReturnType<typeof useMcpEditor>;
  setupCardsWiring: ReturnType<typeof useSetupCardsWiring>;
  agentEditor: ReturnType<typeof useAgentEditor>;
  viewSelectors: ReturnType<typeof useViewSelectors>;
  providerActions: ReturnType<typeof useProviderActions>;
  modalActions: ReturnType<typeof useModalActions>;
  backgroundJobs: ReturnType<typeof useBackgroundJobs>;
  modalEditorActions: ReturnType<typeof useModalEditorActions>;
  planPanel: ReturnType<typeof usePlanPanel>;
  adjustModelReasoningEffort: (modelId: string, direction: 1 | -1) => void;
  openApiKeyModal: () => void;
  processMessage: (
    text: string,
    displayText?: string | undefined,
    images?: { path: string; mediaType: string; base64: string }[] | undefined,
    internalActivity?: boolean | "autopilot",
  ) => Promise<void>;
  startupConfig: AppProps["startupConfig"];
}

// Create the flat context on a key press only. Never spread entire domains on render.
export function keyContext(params: KeyRoutingParams): KeyCtx {
  return {
    activateEeConnectAction: params.setupCardsWiring.activateEeConnectAction,
    activateNeedsKeyAction: params.setupCardsWiring.activateNeedsKeyAction,
    activeHaltCard: params.idealRecoveryState.activeHaltCard,
    activeTurnRef: params.activeTurnRef,
    advanceNeedsKeyQueue: params.setupCardsWiring.advanceNeedsKeyQueue,
    agent: params.agent,
    agentRows: params.viewSelectors.agentRows,
    agentRuntime: params.agentRuntime,
    agentsEditorField: params.agentEditor.agentsEditorField,
    agentsModalIndex: params.agentEditor.agentsModalIndex,
    apiKeyPrompt: params.modelCredentials.apiKeyPrompt,
    applySandboxMode: params.applySandboxMode,
    applySandboxSettings: params.applySandboxSettings,
    askUserResolversRef: params.turnSessionState.askUserResolversRef,
    beginTelegramFromConnect: params.beginTelegramFromConnect,
    btwState: params.composerState.btwState,
    cancelProviderOAuth: params.modelCredentials.cancelProviderOAuth,
    clearInterCardHeartbeat: params.clearInterCardHeartbeat,
    clearScrollLock: params.scrollLockActions.clearScrollLock,
    closeApiKeyModal: params.closeApiKeyModal,
    closeApprovalEvent: params.closeApprovalEvent,
    configuredProviders: params.modelCredentials.configuredProviders,
    confirmLspSetupSelection: params.setupCardsWiring.confirmLspSetupSelection,
    connectModalIndex: params.telegramRemnantState.connectModalIndex,
    copyTuiSelectionToHost: params.copyTuiSelectionToHost,
    councilCardStateRef: params.councilViewState.councilCardStateRef,
    councilMessagesRef: params.councilViewState.councilMessagesRef,
    councilRoundsRef: params.councilRoundsState.councilRoundsRef,
    councilStatusesRef: params.councilRoundsState.councilStatusesRef,
    councilSteerModeRef: params.councilViewState.councilSteerModeRef,
    cycleMcpEditorTransport: params.modalEditorActions.cycleMcpEditorTransport,
    cycleMode: params.cycleMode,
    deleteSavedMcp: params.modalActions.deleteSavedMcp,
    dismissBtw: params.planPanel.dismissBtw,
    dismissEeConnectCard: params.setupCardsWiring.dismissEeConnectCard,
    dismissLspSetupCard: params.setupCardsWiring.dismissLspSetupCard,
    dismissPlan: params.planPanel.dismissPlan,
    editingSubagent: params.agentEditor.editingSubagent,
    editSavedMcp: params.modalActions.editSavedMcp,
    eeConnectModeRef: params.setupCardsState.eeConnectModeRef,
    eeConnectVisibleRef: params.setupCardsState.eeConnectVisibleRef,
    engageScrollLock: params.scrollLockActions.engageScrollLock,
    filteredSlashItems: params.viewSelectors.filteredSlashItems,
    haltSelectedIndexRef: params.idealRecoveryState.haltSelectedIndexRef,
    handleCommand: params.handleCommand,
    handleExit: params.handleExit,
    handlePlanSelect: params.planPanel.handlePlanSelect,
    handleSlashMenuSelect: params.handleSlashMenuSelect,
    historyDraftRef: params.composerState.historyDraftRef,
    historyIndexRef: params.composerState.historyIndexRef,
    initNewFormRef: params.idealRecoveryState.initNewFormRef,
    inputHistoryRef: params.composerState.inputHistoryRef,
    inputRef: params.composerState.inputRef,
    interruptActiveRun: params.interruptActiveRun,
    isPinnedExactly: params.scrollLockActions.isPinnedExactly,
    isProcessing: params.isProcessing,
    isProcessingRef: params.isProcessingRef,
    isSinglePlan: params.planPanel.isSinglePlan,
    jobRows: params.backgroundJobs.jobRows,
    jobsModalIndex: params.backgroundJobs.jobsModalIndex,
    lastIdealIdeaRef: params.lastIdealIdeaRef,
    lspSetupCursorRef: params.setupCardsState.lspSetupCursorRef,
    lspSetupModeRef: params.setupCardsState.lspSetupModeRef,
    lspSetupSelectedRef: params.setupCardsState.lspSetupSelectedRef,
    lspSetupVisibleRef: params.setupCardsState.lspSetupVisibleRef,
    mcpEditorField: params.mcpEditor.mcpEditorField,
    mcpEditorFields: params.viewSelectors.mcpEditorFields,
    mcpModalIndex: params.mcpEditor.mcpModalIndex,
    mcpRows: params.viewSelectors.mcpRows,
    messages: params.messages,
    modalOpenOrderRef: params.modalOpenOrderRef,
    model: params.modelCredentials.model,
    needsKeyModeRef: params.setupCardsState.needsKeyModeRef,
    needsKeyQueueRef: params.setupCardsState.needsKeyQueueRef,
    oauthLogin: params.modelCredentials.oauthLogin,
    oauthProviders: params.modelCredentials.oauthProviders,
    onRelaunch: params.onRelaunch,
    openCatalogMcp: params.modalActions.openCatalogMcp,
    openMcpEditor: params.modalActions.openMcpEditor,
    openSubagentEditor: params.modalEditorActions.openSubagentEditor,
    originalIdealPromptRef: params.originalIdealPromptRef,
    pasteBlocksRef: params.composerState.pasteBlocksRef,
    pasteCounterRef: params.composerState.pasteCounterRef,
    pendingCouncilPreflight: params.councilViewState.pendingCouncilPreflight,
    pendingCouncilQuestionRef: params.councilViewState.pendingCouncilQuestionRef,
    pendingPaymentApprovalRef: params.approvalQueue.pendingPaymentApprovalRef,
    planQuestions: params.planPanel.planQuestions,
    planTabCount: params.planPanel.planTabCount,
    pointToExistingForm: params.pointToExistingForm,
    pqsRef: params.composerState.pqsRef,
    preflightCardStateRef: params.councilViewState.preflightCardStateRef,
    processMessageRef: params.processMessageRef,
    providerChipIndexRef: params.modelCredentials.providerChipIndexRef,
    providersWithKey: params.modelCredentials.providersWithKey,
    pushToast: params.pushToast,
    queuedMessagesRef: params.queuedMessagesRef,
    refreshBackgroundSnapshot: params.backgroundJobs.refreshBackgroundSnapshot,
    removeEditingSubagent: params.modalEditorActions.removeEditingSubagent,
    removeSchedule: params.modalEditorActions.removeSchedule,
    replacePasteBlocks: params.replacePasteBlocks,
    runScaffoldAttempt: params.runScaffoldAttempt,
    runUpdateFromUi: params.runUpdateFromUi,
    safetyOverrideResolversRef: params.turnSessionState.safetyOverrideResolversRef,
    sandboxMode: params.sandboxWalletState.sandboxMode,
    sandboxSettings: params.sandboxWalletState.sandboxSettings,
    sandboxSettingsEditBuffer: params.sandboxWalletState.sandboxSettingsEditBuffer,
    sandboxSettingsEditing: params.sandboxWalletState.sandboxSettingsEditing,
    sandboxSettingsFocusIndexRef: params.sandboxWalletState.sandboxSettingsFocusIndexRef,
    scheduleModalIndex: params.agentEditor.scheduleModalIndex,
    scheduleRows: params.viewSelectors.scheduleRows,
    scrollRef: params.scrollRef,
    scrollToBottom: params.scrollLockActions.scrollToBottom,
    scrollToBottomForced: params.scrollLockActions.scrollToBottomForced,
    sessionId: params.turnSessionState.sessionId,
    sessionPickerIndexRef: params.modelCredentials.sessionPickerIndexRef,
    sessionPickerList: params.modelCredentials.sessionPickerList,
    setActiveHaltCard: params.idealRecoveryState.setActiveHaltCard,
    setAgentsEditorError: params.agentEditor.setAgentsEditorError,
    setAgentsEditorField: params.agentEditor.setAgentsEditorField,
    setAgentsEditorModelIndex: params.agentEditor.setAgentsEditorModelIndex,
    setAgentsModalIndex: params.agentEditor.setAgentsModalIndex,
    setAgentsSearchQuery: params.agentEditor.setAgentsSearchQuery,
    setApiKeyPrompt: params.modelCredentials.setApiKeyPrompt,
    setAsDefaultProvider: params.providerActions.setAsDefaultProvider,
    setConnectModalIndex: params.telegramRemnantState.setConnectModalIndex,
    setCouncilCardStateSync: params.councilViewState.setCouncilCardStateSync,
    setCouncilProgress: params.setCouncilProgress,
    setCouncilSteerMode: params.councilViewState.setCouncilSteerMode,
    setCouncilTodoExpanded: params.councilViewState.setCouncilTodoExpanded,
    setCouncilTranscriptExpanded: params.councilViewState.setCouncilTranscriptExpanded,
    setEditingMcpId: params.mcpEditor.setEditingMcpId,
    setEditingSubagent: params.agentEditor.setEditingSubagent,
    setEeConnectError: params.setupCardsState.setEeConnectError,
    setEeConnectIndex: params.setupCardsState.setEeConnectIndex,
    setEeConnectMode: params.setupCardsState.setEeConnectMode,
    setExpandedMessages: params.composerState.setExpandedMessages,
    setHaltSelectedIndex: params.idealRecoveryState.setHaltSelectedIndex,
    setInitNewForm: params.idealRecoveryState.setInitNewForm,
    setJobsExpandedId: params.backgroundJobs.setJobsExpandedId,
    setJobsModalIndex: params.backgroundJobs.setJobsModalIndex,
    setLspSetupCursor: params.setupCardsState.setLspSetupCursor,
    setLspSetupSelected: params.setupCardsState.setLspSetupSelected,
    setMcpEditorError: params.mcpEditor.setMcpEditorError,
    setMcpEditorField: params.mcpEditor.setMcpEditorField,
    setMcpModalIndex: params.mcpEditor.setMcpModalIndex,
    setMcpSearchQuery: params.mcpEditor.setMcpSearchQuery,
    setMessages: params.setMessages,
    setModelPickerFocus: params.modelCredentials.setModelPickerFocus,
    setModelSearchQuery: params.modelCredentials.setModelSearchQuery,
    setNeedsKeyError: params.setupCardsState.setNeedsKeyError,
    setNeedsKeyIndex: params.setupCardsState.setNeedsKeyIndex,
    setNeedsKeyMode: params.setupCardsState.setNeedsKeyMode,
    setPendingCouncilPreflight: params.councilViewState.setPendingCouncilPreflight,
    setPendingCouncilQuestionSync: params.councilViewState.setPendingCouncilQuestionSync,
    setPendingPaymentApproval: params.approvalQueue.setPendingPaymentApproval,
    setPointToExistingForm: params.setPointToExistingForm,
    setPqs: params.composerState.setPqs,
    setPreflightCardStateSync: params.councilViewState.setPreflightCardStateSync,
    setProviderChipIndex: params.modelCredentials.setProviderChipIndex,
    setQueuedMessages: params.setQueuedMessages,
    setRailVisible: params.setRailVisible,
    setSandboxSettingsEditBuffer: params.sandboxWalletState.setSandboxSettingsEditBuffer,
    setSandboxSettingsEditing: params.sandboxWalletState.setSandboxSettingsEditing,
    setSandboxSettingsFocusIndex: params.sandboxWalletState.setSandboxSettingsFocusIndex,
    setScheduleModalIndex: params.agentEditor.setScheduleModalIndex,
    setScheduleSearchQuery: params.agentEditor.setScheduleSearchQuery,
    setSelectedRound: params.councilRoundsState.setSelectedRound,
    setSessionPickerIndex: params.modelCredentials.setSessionPickerIndex,
    setShowAgentsEditor: params.agentEditor.setShowAgentsEditor,
    setShowAgentsModal: params.agentEditor.setShowAgentsModal,
    setShowConnectModal: params.telegramRemnantState.setShowConnectModal,
    setShowJobsModal: params.backgroundJobs.setShowJobsModal,
    setShowMcpEditor: params.mcpEditor.setShowMcpEditor,
    setShowMcpModal: params.mcpEditor.setShowMcpModal,
    setShowModelPicker: params.modelCredentials.setShowModelPicker,
    setShowSandboxPicker: params.sandboxWalletState.setShowSandboxPicker,
    setShowScheduleModal: params.agentEditor.setShowScheduleModal,
    setShowSessionPicker: params.modelCredentials.setShowSessionPicker,
    setShowSlashMenuSync: params.composerState.setShowSlashMenuSync,
    setShowTelegramPairModal: params.telegramRemnantState.setShowTelegramPairModal,
    setShowTelegramTokenModal: params.telegramRemnantState.setShowTelegramTokenModal,
    setShowUpdateModal: params.setShowUpdateModal,
    setShowWalletPicker: params.sandboxWalletState.setShowWalletPicker,
    setSlashMenuIndex: params.composerState.setSlashMenuIndex,
    setSlashSearchQuery: params.composerState.setSlashSearchQuery,
    setStanceCell: params.councilViewState.setStanceCell,
    setStanceMatrixOpen: params.councilViewState.setStanceMatrixOpen,
    setTelegramPairError: params.telegramRemnantState.setTelegramPairError,
    setTelegramTokenError: params.telegramRemnantState.setTelegramTokenError,
    settleToolApproval: params.settleToolApproval,
    setWalletFocusIndex: params.sandboxWalletState.setWalletFocusIndex,
    setWalletSettings: params.sandboxWalletState.setWalletSettings,
    showAgentsEditorRef: params.showAgentsEditorRef,
    showAgentsModalRef: params.showAgentsModalRef,
    showApiKeyModalRef: params.showApiKeyModalRef,
    showConnectModalRef: params.telegramRemnantState.showConnectModalRef,
    showJobsModalRef: params.backgroundJobs.showJobsModalRef,
    showMcpEditorRef: params.showMcpEditorRef,
    showMcpModalRef: params.showMcpModalRef,
    showModelPicker: params.modelCredentials.showModelPicker,
    showPlanPanel: params.planPanel.showPlanPanel,
    showSandboxPicker: params.sandboxWalletState.showSandboxPicker,
    showScheduleDetails: params.modalEditorActions.showScheduleDetails,
    showScheduleModalRef: params.showScheduleModalRef,
    showSessionPicker: params.modelCredentials.showSessionPicker,
    showSlashMenuRef: params.composerState.showSlashMenuRef,
    showTelegramPairModalRef: params.telegramRemnantState.showTelegramPairModalRef,
    showTelegramTokenModalRef: params.telegramRemnantState.showTelegramTokenModalRef,
    showUpdateModalRef: params.showUpdateModalRef,
    showWalletPicker: params.sandboxWalletState.showWalletPicker,
    slashMenuIndex: params.composerState.slashMenuIndex,
    slashSearchQuery: params.composerState.slashSearchQuery,
    stanceDimsRef: params.councilRoundsState.stanceDimsRef,
    stanceMatrixOpenRef: params.councilViewState.stanceMatrixOpenRef,
    startInterCardHeartbeat: params.startInterCardHeartbeat,
    startProviderOAuth: params.providerActions.startProviderOAuth,
    stopBackgroundJob: params.modalEditorActions.stopBackgroundJob,
    submitApiKey: params.submitApiKey,
    submitEeConnectToken: params.setupCardsWiring.submitEeConnectToken,
    submitMcpEditor: params.modalEditorActions.submitMcpEditor,
    submitNeedsKeyKey: params.setupCardsWiring.submitNeedsKeyKey,
    submitPlanAnswers: params.planPanel.submitPlanAnswers,
    submitProviderKey: params.providerActions.submitProviderKey,
    submitSubagentEditor: params.modalEditorActions.submitSubagentEditor,
    submitTelegramPair: params.submitTelegramPair,
    submitTelegramToken: params.submitTelegramToken,
    toggleProviderEnabled: params.providerActions.toggleProviderEnabled,
    toggleSavedMcp: params.modalActions.toggleSavedMcp,
    toggleTurnExpanded: params.councilViewState.toggleTurnExpanded,
    toolLoopCapResolversRef: params.turnSessionState.toolLoopCapResolversRef,
    typeaheadRef: params.typeaheadRef,
    walletDisplayInfo: params.sandboxWalletState.walletDisplayInfo,
    walletFocusIndexRef: params.sandboxWalletState.walletFocusIndexRef,
    walletSettings: params.sandboxWalletState.walletSettings,
    workerApprovalDecisionsRef: params.approvalQueue.workerApprovalDecisionsRef,
    workerApprovalScrollRef: params.approvalQueue.workerApprovalScrollRef,
  };
}
