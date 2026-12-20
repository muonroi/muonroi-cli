/**
 * hooks/use-key-routing.ts — one job: build handleKey (its ctx is built inside the memoized callback; the deps
 * array is FROZEN as before) and register it with useKeyboard, the last keyboard hook.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { KeyEvent, ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import { routeKey, type KeyCtx } from "../keys/route.js";
import { useKeyboard } from "@opentui/react";
import type { HaltChunk } from "../../../product-loop/types.js";
import type {
  ActiveTurnState,
  PasteBlock,
  PaymentApprovalCard,
  QueuedMessage,
  WalletDisplayInfo,
} from "../../types.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { SubagentBrowseRow } from "../../agents-modal.js";
import type { AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import type { ApiKeyPromptState } from "../../modals/model-picker-modal.js";
import type { SandboxMode, SandboxSettings } from "../../../utils/settings-sandbox.js";
import type { BtwState } from "../../components/btw-overlay.js";
import type { ProviderId } from "../../../providers/types.js";
import type { CouncilCardState } from "../../components/council-question-card.js";
import type {
  ChatEntry,
  CouncilMessage,
  CouncilQuestionData,
  CouncilRoundRecord,
  CouncilStatusData,
  PlanQuestion,
  ResumeEntry,
} from "../../../types/index.js";
import type { CustomSubagentConfig, McpServerConfig } from "../../../utils/settings-types.js";
import type { EeConnectCardMode } from "../../modals/ee-connect-card.js";
import type { SlashMenuItem } from "../../slash/menu-items.js";
import type { LiveRef, LiveUpdate } from "../../live-state.js";
import type { FeStack, InitNewFormState } from "../../components/init-new-form-card.js";
import type { AgentActivity } from "../../utils/agent-activities.js";
import type { LspSetupCardMode } from "../../modals/lsp-setup-card.js";
import type { McpBrowserRow, McpEditorDraft, McpEditorField } from "../../mcp-modal-types.js";
import type { ModalOpenOrder } from "../../modal-focus.js";
import type { NeedsKeyCardMode } from "../../modals/mcp-needs-key-card.js";
import type { MissingKeyServer } from "../../../mcp/key-requirements.js";
import type { McpCatalogEntry } from "../../../mcp/catalog.js";
import type { PointToExistingFormState } from "../../components/point-to-existing-form-card.js";
import type { PlanQuestionsState } from "../../plan.js";
import type { ToastLevel } from "../../components/Toast.js";
import type { StoredSchedule } from "../../../tools/schedule.js";
import type { BBTemplateInfo } from "../../../scaffold/init-new.js";
import type { SafetyOverrideVerdict } from "../../../orchestrator/safety-askcard.js";
import type { ScheduleBrowseRow } from "../../schedule-modal.js";
import type { ToolApprovalAskInfo } from "../../../orchestrator/tool-approval.js";
import type { TypeaheadState } from "../../hooks/useTypeahead.js";

export interface KeyRoutingParams {
  activateEeConnectAction: () => void;
  activateNeedsKeyAction: () => void;
  activeHaltCard: HaltChunk | null;
  activeTurnRef: RefObject<ActiveTurnState | null>;
  adjustModelReasoningEffort: (modelId: string, direction: 1 | -1) => void;
  advanceNeedsKeyQueue: () => void;
  agent: Agent;
  agentRows: SubagentBrowseRow[];
  agentRuntime: AgentModeRuntime | undefined;
  agentsEditorField: "name" | "instruction" | "model";
  agentsModalIndex: number;
  apiKeyPrompt: ApiKeyPromptState | null;
  applySandboxMode: (next: SandboxMode) => void;
  applySandboxSettings: (next: SandboxSettings) => void;
  askUserResolversRef: RefObject<Map<string, (answer: string) => void>>;
  beginTelegramFromConnect: () => void;
  btwState: BtwState | null;
  cancelProviderOAuth: () => void;
  clearInterCardHeartbeat: () => void;
  clearScrollLock: () => void;
  closeApiKeyModal: () => void;
  closeApprovalEvent: (
    close:
      | { kind: "answered"; allowed: boolean }
      | { kind: "cancel" }
      | { kind: "withdrawn"; reason: string; notice: string },
    onlyQuestionId?: string | undefined,
  ) => void;
  configuredProviders: ProviderId[];
  confirmLspSetupSelection: () => void;
  connectModalIndex: number;
  copyTuiSelectionToHost: () => boolean;
  councilCardStateRef: RefObject<CouncilCardState | null>;
  councilMessagesRef: RefObject<CouncilMessage[]>;
  councilRoundsRef: RefObject<CouncilRoundRecord[]>;
  councilStatusesRef: RefObject<CouncilStatusData[]>;
  councilSteerModeRef: RefObject<boolean>;
  cycleMcpEditorTransport: (direction?: 1 | -1) => void;
  cycleMode: () => void;
  deleteSavedMcp: (server: McpServerConfig) => void;
  dismissBtw: () => void;
  dismissEeConnectCard: (snooze: boolean) => void;
  dismissLspSetupCard: (snooze: boolean) => void;
  dismissPlan: () => void;
  editingSubagent: CustomSubagentConfig | null;
  editSavedMcp: (server: McpServerConfig) => void;
  eeConnectModeRef: RefObject<EeConnectCardMode>;
  eeConnectVisibleRef: RefObject<boolean>;
  engageScrollLock: () => void;
  filteredModelIds: string[];
  filteredSlashItems: SlashMenuItem[];
  haltSelectedIndex: number;
  haltSelectedIndexRef: LiveRef<number>;
  handleCommand: (cmd: string) => boolean;
  handleExit: () => void;
  handlePlanSelect: (
    q: PlanQuestion,
    idx: number,
    options: { id: string; label: string }[],
    showCustom: boolean,
  ) => void;
  handleSlashMenuSelect: (item: SlashMenuItem) => true | undefined;
  historyDraftRef: RefObject<string>;
  historyIndexRef: RefObject<number>;
  initNewForm: InitNewFormState | null;
  initNewFormRef: LiveRef<InitNewFormState | null>;
  inputHistoryRef: RefObject<string[]>;
  inputRef: RefObject<TextareaRenderable | null>;
  interruptActiveRun: (key?: KeyEvent | undefined) => boolean;
  isPinnedExactly: () => boolean;
  isPlanConfirmTab: boolean;
  isProcessing: boolean;
  isProcessingRef: RefObject<boolean>;
  isSinglePlan: boolean;
  jobRows: AgentActivity[];
  jobsModalIndex: number;
  lastIdealIdeaRef: RefObject<string>;
  lspSetupCursorRef: RefObject<number>;
  lspSetupModeRef: RefObject<LspSetupCardMode>;
  lspSetupSelectedRef: RefObject<ReadonlySet<string>>;
  lspSetupVisibleRef: RefObject<boolean>;
  mcpEditorField: McpEditorField;
  mcpEditorFields: McpEditorField[];
  mcpModalIndex: number;
  mcpRows: McpBrowserRow[];
  messages: ChatEntry[];
  modalOpenOrderRef: RefObject<ModalOpenOrder>;
  model: string;
  modelPickerFocus: "models" | "providers";
  modelPickerIndex: number;
  needsKeyModeRef: RefObject<NeedsKeyCardMode>;
  needsKeyQueueRef: RefObject<MissingKeyServer[]>;
  oauthLogin: { provider: ProviderId; error: string | null } | null;
  oauthProviders: ReadonlySet<ProviderId>;
  onRelaunch: any;
  openApiKeyModal: () => void;
  openCatalogMcp: (entry: McpCatalogEntry) => void;
  openMcpEditor: (draft: McpEditorDraft, editingId?: string | null) => void;
  openSubagentEditor: (agent: CustomSubagentConfig | null) => void;
  originalIdealPromptRef: RefObject<string | null>;
  pasteBlocksRef: RefObject<PasteBlock[]>;
  pasteCounterRef: RefObject<number>;
  pendingCouncilPreflight: {
    preflightId: string;
    problemStatement: string;
    constraints: string[];
    successCriteria: string[];
    scope: string;
    participants: { role: string; model: string }[];
    researchNeeded: boolean;
  } | null;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  pendingPaymentApproval: PaymentApprovalCard | null;
  pendingPaymentApprovalRef: LiveRef<PaymentApprovalCard | null>;
  planQuestions: PlanQuestion[];
  planTabCount: number;
  pointToExistingForm: PointToExistingFormState | null;
  pqs: PlanQuestionsState;
  pqsRef: LiveRef<PlanQuestionsState>;
  preflightCardStateRef: RefObject<CouncilCardState | null>;
  processMessage: (
    text: string,
    displayText?: string | undefined,
    images?: { path: string; mediaType: string; base64: string }[] | undefined,
    internalActivity?: boolean | "autopilot",
  ) => Promise<void>;
  processMessageRef: RefObject<
    (
      text: string,
      displayText?: string | undefined,
      internalActivity?: boolean | "autopilot" | undefined,
    ) => void | Promise<void>
  >;
  providerChipIndex: number;
  providerChipIndexRef: LiveRef<number>;
  providersWithKey: ReadonlySet<ProviderId>;
  pushToast: (level: ToastLevel, text: string) => void;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  refreshBackgroundSnapshot: () => void;
  removeEditingSubagent: () => void;
  removeSchedule: (schedule: StoredSchedule) => void;
  replacePasteBlocks: (next: PasteBlock[]) => void;
  runScaffoldAttempt: (replayInputs: {
    projectName: string;
    feStack: FeStack;
    bbTemplate?: BBTemplateInfo | undefined;
    eePackages?: string[] | undefined;
    commercial?: boolean | undefined;
  }) => Promise<void>;
  runUpdateFromUi: () => void;
  safetyOverrideResolversRef: RefObject<Map<string, (verdict: SafetyOverrideVerdict) => void>>;
  sandboxMode: SandboxMode;
  sandboxSettings: SandboxSettings;
  sandboxSettingsEditBuffer: string;
  sandboxSettingsEditing: string | null;
  sandboxSettingsFocusIndex: number;
  sandboxSettingsFocusIndexRef: LiveRef<number>;
  scheduleModalIndex: number;
  scheduleRows: ScheduleBrowseRow[];
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  scrollToBottom: () => void;
  scrollToBottomForced: () => void;
  sessionId: string | null;
  sessionPickerIndex: number;
  sessionPickerIndexRef: LiveRef<number>;
  sessionPickerList: ResumeEntry[];
  setActiveHaltCard: Dispatch<SetStateAction<HaltChunk | null>>;
  setAgentsEditorError: Dispatch<SetStateAction<string | null>>;
  setAgentsEditorField: Dispatch<SetStateAction<"name" | "instruction" | "model">>;
  setAgentsEditorModelIndex: Dispatch<SetStateAction<number>>;
  setAgentsModalIndex: Dispatch<SetStateAction<number>>;
  setAgentsSearchQuery: Dispatch<SetStateAction<string>>;
  setApiKeyPrompt: Dispatch<SetStateAction<ApiKeyPromptState | null>>;
  setAsDefaultProvider: (provider: ProviderId) => void;
  setConnectModalIndex: Dispatch<SetStateAction<number>>;
  setCouncilCardStateSync: (
    v: CouncilCardState | ((prev: CouncilCardState | null) => CouncilCardState | null) | null,
  ) => void;
  setCouncilProgress: Dispatch<
    SetStateAction<{
      status: "error" | "done" | "running";
      specPath: string;
      hasContent: boolean;
      error?: string | undefined;
    } | null>
  >;
  setCouncilSteerMode: Dispatch<SetStateAction<boolean>>;
  setCouncilTodoExpanded: Dispatch<SetStateAction<boolean>>;
  setCouncilTranscriptExpanded: Dispatch<SetStateAction<boolean>>;
  setEditingMcpId: Dispatch<SetStateAction<string | null>>;
  setEditingSubagent: Dispatch<SetStateAction<CustomSubagentConfig | null>>;
  setEeConnectError: Dispatch<SetStateAction<string | null>>;
  setEeConnectIndex: Dispatch<SetStateAction<number>>;
  setEeConnectMode: Dispatch<SetStateAction<EeConnectCardMode>>;
  setExpandedMessages: Dispatch<SetStateAction<Set<number>>>;
  setHaltSelectedIndex: (update: LiveUpdate<number>) => void;
  setInitNewForm: (update: LiveUpdate<InitNewFormState | null>) => void;
  setJobsExpandedId: Dispatch<SetStateAction<string | null>>;
  setJobsModalIndex: Dispatch<SetStateAction<number>>;
  setLspSetupCursor: Dispatch<SetStateAction<number>>;
  setLspSetupSelected: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setMcpEditorError: Dispatch<SetStateAction<string | null>>;
  setMcpEditorField: Dispatch<SetStateAction<McpEditorField>>;
  setMcpModalIndex: Dispatch<SetStateAction<number>>;
  setMcpSearchQuery: Dispatch<SetStateAction<string>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setModel: Dispatch<SetStateAction<string>>;
  setModelPickerFocus: Dispatch<SetStateAction<"models" | "providers">>;
  setModelPickerIndex: Dispatch<SetStateAction<number>>;
  setModelSearchQuery: Dispatch<SetStateAction<string>>;
  setNeedsKeyError: Dispatch<SetStateAction<string | null>>;
  setNeedsKeyIndex: Dispatch<SetStateAction<number>>;
  setNeedsKeyMode: Dispatch<SetStateAction<NeedsKeyCardMode>>;
  setPendingCouncilPreflight: Dispatch<
    SetStateAction<{
      preflightId: string;
      problemStatement: string;
      constraints: string[];
      successCriteria: string[];
      scope: string;
      participants: { role: string; model: string }[];
      researchNeeded: boolean;
    } | null>
  >;
  setPendingCouncilQuestionSync: (v: CouncilQuestionData | null) => void;
  setPendingPaymentApproval: (update: LiveUpdate<PaymentApprovalCard | null>) => void;
  setPointToExistingForm: Dispatch<SetStateAction<PointToExistingFormState | null>>;
  setPqs: (update: LiveUpdate<PlanQuestionsState>) => void;
  setPreflightCardStateSync: (
    v: CouncilCardState | ((prev: CouncilCardState | null) => CouncilCardState | null) | null,
  ) => void;
  setProviderChipIndex: (update: LiveUpdate<number>) => void;
  setQueuedMessages: Dispatch<SetStateAction<string[]>>;
  setRailVisible: Dispatch<SetStateAction<boolean>>;
  setSandboxSettingsEditBuffer: Dispatch<SetStateAction<string>>;
  setSandboxSettingsEditing: Dispatch<SetStateAction<string | null>>;
  setSandboxSettingsFocusIndex: (update: LiveUpdate<number>) => void;
  setScheduleModalIndex: Dispatch<SetStateAction<number>>;
  setScheduleSearchQuery: Dispatch<SetStateAction<string>>;
  setSelectedRound: Dispatch<SetStateAction<number | null>>;
  setSessionPickerIndex: (update: LiveUpdate<number>) => void;
  setShowAgentsEditor: Dispatch<SetStateAction<boolean>>;
  setShowAgentsModal: Dispatch<SetStateAction<boolean>>;
  setShowConnectModal: Dispatch<SetStateAction<boolean>>;
  setShowJobsModal: Dispatch<SetStateAction<boolean>>;
  setShowMcpEditor: Dispatch<SetStateAction<boolean>>;
  setShowMcpModal: Dispatch<SetStateAction<boolean>>;
  setShowModelPicker: Dispatch<SetStateAction<boolean>>;
  setShowSandboxPicker: Dispatch<SetStateAction<boolean>>;
  setShowScheduleModal: Dispatch<SetStateAction<boolean>>;
  setShowSessionPicker: Dispatch<SetStateAction<boolean>>;
  setShowSlashMenuSync: (v: boolean | ((prev: boolean) => boolean)) => void;
  setShowTelegramPairModal: Dispatch<SetStateAction<boolean>>;
  setShowTelegramTokenModal: Dispatch<SetStateAction<boolean>>;
  setShowUpdateModal: Dispatch<SetStateAction<boolean>>;
  setShowWalletPicker: Dispatch<SetStateAction<boolean>>;
  setSlashMenuIndex: Dispatch<SetStateAction<number>>;
  setSlashSearchQuery: Dispatch<SetStateAction<string>>;
  setStanceCell: Dispatch<SetStateAction<{ row: number; col: number }>>;
  setStanceMatrixOpen: Dispatch<SetStateAction<boolean>>;
  setTelegramPairError: Dispatch<SetStateAction<string | null>>;
  setTelegramTokenError: Dispatch<SetStateAction<string | null>>;
  settleToolApproval: (info: ToolApprovalAskInfo, verdict: "allow" | "deny") => void;
  setWalletFocusIndex: (update: LiveUpdate<number>) => void;
  setWalletSettings: Dispatch<SetStateAction<Record<string, unknown>>>;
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
  showScheduleDetails: (schedule: StoredSchedule) => void;
  showScheduleModalRef: RefObject<boolean>;
  showSessionPicker: boolean;
  showSlashMenuRef: RefObject<boolean>;
  showTelegramPairModalRef: RefObject<boolean>;
  showTelegramTokenModalRef: RefObject<boolean>;
  showUpdateModalRef: RefObject<boolean>;
  showWalletPicker: boolean;
  slashMenuIndex: number;
  slashSearchQuery: string;
  stanceDimsRef: RefObject<{ rows: number; cols: number }>;
  stanceMatrixOpenRef: RefObject<boolean>;
  startInterCardHeartbeat: (label: string) => void;
  startProviderOAuth: (provider: ProviderId, activateAfterLogin?: boolean) => Promise<void>;
  startupConfig: any;
  stopBackgroundJob: (row: AgentActivity) => void;
  submitApiKey: () => void;
  submitEeConnectToken: () => void;
  submitMcpEditor: () => void;
  submitNeedsKeyKey: () => void;
  submitPlanAnswers: () => void;
  submitProviderKey: () => Promise<void>;
  submitSubagentEditor: () => void;
  submitTelegramPair: () => Promise<void>;
  submitTelegramToken: () => void;
  toggleModelDisabled: (modelId: string) => void;
  toggleProviderEnabled: (provider: ProviderId) => void;
  toggleSavedMcp: (server: McpServerConfig) => void;
  toggleTurnExpanded: (idx: number) => void;
  toolLoopCapResolversRef: RefObject<Map<string, (verdict: "continue" | "stop") => void>>;
  typeaheadRef: RefObject<TypeaheadState>;
  walletDisplayInfo: WalletDisplayInfo;
  walletFocusIndex: number;
  walletFocusIndexRef: LiveRef<number>;
  walletSettings: Record<string, unknown>;
  workerApprovalDecisionsRef: RefObject<Set<string>>;
  workerApprovalScrollRef: RefObject<ScrollBoxRenderable | null>;
}

export function useKeyRouting(params: KeyRoutingParams) {
  const {
    activateEeConnectAction,
    activateNeedsKeyAction,
    activeHaltCard,
    activeTurnRef,
    adjustModelReasoningEffort,
    advanceNeedsKeyQueue,
    agent,
    agentRows,
    agentRuntime,
    agentsEditorField,
    agentsModalIndex,
    apiKeyPrompt,
    applySandboxMode,
    applySandboxSettings,
    askUserResolversRef,
    beginTelegramFromConnect,
    btwState,
    cancelProviderOAuth,
    clearInterCardHeartbeat,
    clearScrollLock,
    closeApiKeyModal,
    closeApprovalEvent,
    configuredProviders,
    confirmLspSetupSelection,
    connectModalIndex,
    copyTuiSelectionToHost,
    councilCardStateRef,
    councilMessagesRef,
    councilRoundsRef,
    councilStatusesRef,
    councilSteerModeRef,
    cycleMcpEditorTransport,
    cycleMode,
    deleteSavedMcp,
    dismissBtw,
    dismissEeConnectCard,
    dismissLspSetupCard,
    dismissPlan,
    editingSubagent,
    editSavedMcp,
    eeConnectModeRef,
    eeConnectVisibleRef,
    engageScrollLock,
    filteredModelIds,
    filteredSlashItems,
    haltSelectedIndex,
    haltSelectedIndexRef,
    handleCommand,
    handleExit,
    handlePlanSelect,
    handleSlashMenuSelect,
    historyDraftRef,
    historyIndexRef,
    initNewForm,
    initNewFormRef,
    inputHistoryRef,
    inputRef,
    interruptActiveRun,
    isPinnedExactly,
    isPlanConfirmTab,
    isProcessing,
    isProcessingRef,
    isSinglePlan,
    jobRows,
    jobsModalIndex,
    lastIdealIdeaRef,
    lspSetupCursorRef,
    lspSetupModeRef,
    lspSetupSelectedRef,
    lspSetupVisibleRef,
    mcpEditorField,
    mcpEditorFields,
    mcpModalIndex,
    mcpRows,
    messages,
    modalOpenOrderRef,
    model,
    modelPickerFocus,
    modelPickerIndex,
    needsKeyModeRef,
    needsKeyQueueRef,
    oauthLogin,
    oauthProviders,
    onRelaunch,
    openApiKeyModal,
    openCatalogMcp,
    openMcpEditor,
    openSubagentEditor,
    originalIdealPromptRef,
    pasteBlocksRef,
    pasteCounterRef,
    pendingCouncilPreflight,
    pendingCouncilQuestionRef,
    pendingPaymentApproval,
    pendingPaymentApprovalRef,
    planQuestions,
    planTabCount,
    pointToExistingForm,
    pqs,
    pqsRef,
    preflightCardStateRef,
    processMessage,
    processMessageRef,
    providerChipIndex,
    providerChipIndexRef,
    providersWithKey,
    pushToast,
    queuedMessagesRef,
    refreshBackgroundSnapshot,
    removeEditingSubagent,
    removeSchedule,
    replacePasteBlocks,
    runScaffoldAttempt,
    runUpdateFromUi,
    safetyOverrideResolversRef,
    sandboxMode,
    sandboxSettings,
    sandboxSettingsEditBuffer,
    sandboxSettingsEditing,
    sandboxSettingsFocusIndex,
    sandboxSettingsFocusIndexRef,
    scheduleModalIndex,
    scheduleRows,
    scrollRef,
    scrollToBottom,
    scrollToBottomForced,
    sessionId,
    sessionPickerIndex,
    sessionPickerIndexRef,
    sessionPickerList,
    setActiveHaltCard,
    setAgentsEditorError,
    setAgentsEditorField,
    setAgentsEditorModelIndex,
    setAgentsModalIndex,
    setAgentsSearchQuery,
    setApiKeyPrompt,
    setAsDefaultProvider,
    setConnectModalIndex,
    setCouncilCardStateSync,
    setCouncilProgress,
    setCouncilSteerMode,
    setCouncilTodoExpanded,
    setCouncilTranscriptExpanded,
    setEditingMcpId,
    setEditingSubagent,
    setEeConnectError,
    setEeConnectIndex,
    setEeConnectMode,
    setExpandedMessages,
    setHaltSelectedIndex,
    setInitNewForm,
    setJobsExpandedId,
    setJobsModalIndex,
    setLspSetupCursor,
    setLspSetupSelected,
    setMcpEditorError,
    setMcpEditorField,
    setMcpModalIndex,
    setMcpSearchQuery,
    setMessages,
    setModel,
    setModelPickerFocus,
    setModelPickerIndex,
    setModelSearchQuery,
    setNeedsKeyError,
    setNeedsKeyIndex,
    setNeedsKeyMode,
    setPendingCouncilPreflight,
    setPendingCouncilQuestionSync,
    setPendingPaymentApproval,
    setPointToExistingForm,
    setPqs,
    setPreflightCardStateSync,
    setProviderChipIndex,
    setQueuedMessages,
    setRailVisible,
    setSandboxSettingsEditBuffer,
    setSandboxSettingsEditing,
    setSandboxSettingsFocusIndex,
    setScheduleModalIndex,
    setScheduleSearchQuery,
    setSelectedRound,
    setSessionPickerIndex,
    setShowAgentsEditor,
    setShowAgentsModal,
    setShowConnectModal,
    setShowJobsModal,
    setShowMcpEditor,
    setShowMcpModal,
    setShowModelPicker,
    setShowSandboxPicker,
    setShowScheduleModal,
    setShowSessionPicker,
    setShowSlashMenuSync,
    setShowTelegramPairModal,
    setShowTelegramTokenModal,
    setShowUpdateModal,
    setShowWalletPicker,
    setSlashMenuIndex,
    setSlashSearchQuery,
    setStanceCell,
    setStanceMatrixOpen,
    setTelegramPairError,
    setTelegramTokenError,
    settleToolApproval,
    setWalletFocusIndex,
    setWalletSettings,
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
    showScheduleDetails,
    showScheduleModalRef,
    showSessionPicker,
    showSlashMenuRef,
    showTelegramPairModalRef,
    showTelegramTokenModalRef,
    showUpdateModalRef,
    showWalletPicker,
    slashMenuIndex,
    slashSearchQuery,
    stanceDimsRef,
    stanceMatrixOpenRef,
    startInterCardHeartbeat,
    startProviderOAuth,
    startupConfig,
    stopBackgroundJob,
    submitApiKey,
    submitEeConnectToken,
    submitMcpEditor,
    submitNeedsKeyKey,
    submitPlanAnswers,
    submitProviderKey,
    submitSubagentEditor,
    submitTelegramPair,
    submitTelegramToken,
    toggleModelDisabled,
    toggleProviderEnabled,
    toggleSavedMcp,
    toggleTurnExpanded,
    toolLoopCapResolversRef,
    typeaheadRef,
    walletDisplayInfo,
    walletFocusIndex,
    walletFocusIndexRef,
    walletSettings,
    workerApprovalDecisionsRef,
    workerApprovalScrollRef,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: setters from useMcpEditor/useModelPicker hooks are stable useState setters (stable identity across renders)
  const handleKey = useCallback(
    (key: KeyEvent) => {
      // Bindings the extracted key handlers (app-logic/keys/*) read. Built inside the memoized callback so
      // they are exactly the closures this render captured — the deps array below still decides staleness.
      const ctx: KeyCtx = {
        activateEeConnectAction,
        activateNeedsKeyAction,
        activeHaltCard,
        activeTurnRef,
        advanceNeedsKeyQueue,
        agent,
        agentRows,
        agentRuntime,
        agentsEditorField,
        agentsModalIndex,
        apiKeyPrompt,
        applySandboxMode,
        applySandboxSettings,
        askUserResolversRef,
        beginTelegramFromConnect,
        btwState,
        cancelProviderOAuth,
        clearInterCardHeartbeat,
        clearScrollLock,
        closeApiKeyModal,
        closeApprovalEvent,
        configuredProviders,
        confirmLspSetupSelection,
        connectModalIndex,
        copyTuiSelectionToHost,
        councilCardStateRef,
        councilMessagesRef,
        councilRoundsRef,
        councilStatusesRef,
        councilSteerModeRef,
        cycleMcpEditorTransport,
        cycleMode,
        deleteSavedMcp,
        dismissBtw,
        dismissEeConnectCard,
        dismissLspSetupCard,
        dismissPlan,
        editingSubagent,
        editSavedMcp,
        eeConnectModeRef,
        eeConnectVisibleRef,
        engageScrollLock,
        filteredSlashItems,
        haltSelectedIndexRef,
        handleCommand,
        handleExit,
        handlePlanSelect,
        handleSlashMenuSelect,
        historyDraftRef,
        historyIndexRef,
        initNewFormRef,
        inputHistoryRef,
        inputRef,
        interruptActiveRun,
        isPinnedExactly,
        isProcessing,
        isProcessingRef,
        isSinglePlan,
        jobRows,
        jobsModalIndex,
        lastIdealIdeaRef,
        lspSetupCursorRef,
        lspSetupModeRef,
        lspSetupSelectedRef,
        lspSetupVisibleRef,
        mcpEditorField,
        mcpEditorFields,
        mcpModalIndex,
        mcpRows,
        messages,
        modalOpenOrderRef,
        model,
        needsKeyModeRef,
        needsKeyQueueRef,
        oauthLogin,
        oauthProviders,
        onRelaunch,
        openCatalogMcp,
        openMcpEditor,
        openSubagentEditor,
        originalIdealPromptRef,
        pasteBlocksRef,
        pasteCounterRef,
        pendingCouncilPreflight,
        pendingCouncilQuestionRef,
        pendingPaymentApprovalRef,
        planQuestions,
        planTabCount,
        pointToExistingForm,
        pqsRef,
        preflightCardStateRef,
        processMessageRef,
        providerChipIndexRef,
        providersWithKey,
        pushToast,
        queuedMessagesRef,
        refreshBackgroundSnapshot,
        removeEditingSubagent,
        removeSchedule,
        replacePasteBlocks,
        runScaffoldAttempt,
        runUpdateFromUi,
        safetyOverrideResolversRef,
        sandboxMode,
        sandboxSettings,
        sandboxSettingsEditBuffer,
        sandboxSettingsEditing,
        sandboxSettingsFocusIndexRef,
        scheduleModalIndex,
        scheduleRows,
        scrollRef,
        scrollToBottom,
        scrollToBottomForced,
        sessionId,
        sessionPickerIndexRef,
        sessionPickerList,
        setActiveHaltCard,
        setAgentsEditorError,
        setAgentsEditorField,
        setAgentsEditorModelIndex,
        setAgentsModalIndex,
        setAgentsSearchQuery,
        setApiKeyPrompt,
        setAsDefaultProvider,
        setConnectModalIndex,
        setCouncilCardStateSync,
        setCouncilProgress,
        setCouncilSteerMode,
        setCouncilTodoExpanded,
        setCouncilTranscriptExpanded,
        setEditingMcpId,
        setEditingSubagent,
        setEeConnectError,
        setEeConnectIndex,
        setEeConnectMode,
        setExpandedMessages,
        setHaltSelectedIndex,
        setInitNewForm,
        setJobsExpandedId,
        setJobsModalIndex,
        setLspSetupCursor,
        setLspSetupSelected,
        setMcpEditorError,
        setMcpEditorField,
        setMcpModalIndex,
        setMcpSearchQuery,
        setMessages,
        setModelPickerFocus,
        setModelSearchQuery,
        setNeedsKeyError,
        setNeedsKeyIndex,
        setNeedsKeyMode,
        setPendingCouncilPreflight,
        setPendingCouncilQuestionSync,
        setPendingPaymentApproval,
        setPointToExistingForm,
        setPqs,
        setPreflightCardStateSync,
        setProviderChipIndex,
        setQueuedMessages,
        setRailVisible,
        setSandboxSettingsEditBuffer,
        setSandboxSettingsEditing,
        setSandboxSettingsFocusIndex,
        setScheduleModalIndex,
        setScheduleSearchQuery,
        setSelectedRound,
        setSessionPickerIndex,
        setShowAgentsEditor,
        setShowAgentsModal,
        setShowConnectModal,
        setShowJobsModal,
        setShowMcpEditor,
        setShowMcpModal,
        setShowModelPicker,
        setShowSandboxPicker,
        setShowScheduleModal,
        setShowSessionPicker,
        setShowSlashMenuSync,
        setShowTelegramPairModal,
        setShowTelegramTokenModal,
        setShowUpdateModal,
        setShowWalletPicker,
        setSlashMenuIndex,
        setSlashSearchQuery,
        setStanceCell,
        setStanceMatrixOpen,
        setTelegramPairError,
        setTelegramTokenError,
        settleToolApproval,
        setWalletFocusIndex,
        setWalletSettings,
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
        showScheduleDetails,
        showScheduleModalRef,
        showSessionPicker,
        showSlashMenuRef,
        showTelegramPairModalRef,
        showTelegramTokenModalRef,
        showUpdateModalRef,
        showWalletPicker,
        slashMenuIndex,
        slashSearchQuery,
        stanceDimsRef,
        stanceMatrixOpenRef,
        startInterCardHeartbeat,
        startProviderOAuth,
        stopBackgroundJob,
        submitApiKey,
        submitEeConnectToken,
        submitMcpEditor,
        submitNeedsKeyKey,
        submitPlanAnswers,
        submitProviderKey,
        submitSubagentEditor,
        submitTelegramPair,
        submitTelegramToken,
        toggleProviderEnabled,
        toggleSavedMcp,
        toggleTurnExpanded,
        toolLoopCapResolversRef,
        typeaheadRef,
        walletDisplayInfo,
        walletFocusIndexRef,
        walletSettings,
        workerApprovalDecisionsRef,
        workerApprovalScrollRef,
      };
      routeKey(key, ctx);
    },
    [
      agent,
      agentRows,
      agentsEditorField,
      agentsModalIndex,
      beginTelegramFromConnect,
      btwState,
      closeApiKeyModal,
      connectModalIndex,
      cycleMode,
      cycleMcpEditorTransport,
      deleteSavedMcp,
      dismissBtw,
      dismissPlan,
      editingSubagent,
      editSavedMcp,
      adjustModelReasoningEffort,
      filteredModelIds,
      filteredSlashItems,
      handleExit,
      handlePlanSelect,
      handleSlashMenuSelect,
      interruptActiveRun,
      isPlanConfirmTab,
      isProcessing,
      isSinglePlan,
      mcpEditorField,
      mcpEditorFields,
      mcpModalIndex,
      mcpRows,
      modelPickerIndex,
      modelPickerFocus,
      providerChipIndex,
      configuredProviders,
      toggleProviderEnabled,
      // Model-picker credential sub-modals — MUST stay in deps. handleKey reads
      // these directly; omitting them froze the closure on a stale `null`, which
      // is why typing/pasting into the per-provider key prompt did nothing.
      apiKeyPrompt,
      oauthLogin,
      oauthProviders,
      submitProviderKey,
      startProviderOAuth,
      cancelProviderOAuth,
      openApiKeyModal,
      openCatalogMcp,
      openMcpEditor,
      replacePasteBlocks,
      openSubagentEditor,
      removeSchedule,
      scheduleModalIndex,
      jobRows,
      jobsModalIndex,
      stopBackgroundJob,
      scheduleRows,
      showScheduleDetails,
      submitTelegramPair,
      submitTelegramToken,
      submitNeedsKeyKey,
      activateNeedsKeyAction,
      advanceNeedsKeyQueue,
      submitEeConnectToken,
      activateEeConnectAction,
      dismissEeConnectCard,
      confirmLspSetupSelection,
      dismissLspSetupCard,
      submitMcpEditor,
      submitSubagentEditor,
      planQuestions,
      planTabCount,
      pqs,
      removeEditingSubagent,
      applySandboxMode,
      applySandboxSettings,
      sandboxSettings,
      sandboxSettingsEditing,
      sandboxSettingsEditBuffer,
      sandboxSettingsFocusIndex,
      sandboxMode,
      showModelPicker,
      showPlanPanel,
      showSandboxPicker,
      pendingPaymentApproval,
      processMessage,
      showWalletPicker,
      walletSettings,
      walletFocusIndex,
      walletDisplayInfo,
      setWalletSettings,
      slashMenuIndex,
      submitApiKey,
      submitPlanAnswers,
      copyTuiSelectionToHost,
      toggleSavedMcp,
      messages,
      startupConfig.version,
      pendingCouncilPreflight,
      slashSearchQuery.length,
      slashSearchQuery.slice,
      activeHaltCard,
      haltSelectedIndex,
      handleCommand,
      initNewForm,
      toggleModelDisabled,
      pointToExistingForm,
      setApiKeyPrompt,
      setCouncilCardStateSync,
      setPendingCouncilQuestionSync,
      setShowSlashMenuSync,
      setPreflightCardStateSync,
      setModelSearchQuery,
      setProviderChipIndex,
      setModelPickerFocus,
      setShowModelPicker,
      setModelPickerIndex,
      setModel,
      showSessionPicker,
      sessionPickerList,
      sessionPickerIndex,
      setShowSessionPicker,
      setSessionPickerIndex,
      scrollToBottomForced,
      isPinnedExactly,
      clearScrollLock,
      // FROZEN (phase 2 keeps this array byte-identical; fixing it is a behaviour change, phase 3).
      // Read via ctx but omitted, so a key press can see a stale copy of: agentRuntime,
      // clearInterCardHeartbeat, closeApprovalEvent, engageScrollLock, model, onRelaunch, providersWithKey,
      // pushToast, refreshBackgroundSnapshot, runScaffoldAttempt, runUpdateFromUi, scrollToBottom, sessionId,
      // setAsDefaultProvider, settleToolApproval, startInterCardHeartbeat, toggleTurnExpanded.
    ],
  );
  useKeyboard(handleKey);
}
