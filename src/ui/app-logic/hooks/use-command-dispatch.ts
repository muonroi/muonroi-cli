/**
 * hooks/use-command-dispatch.ts — one job: build handleCommand and handleSlashMenuSelect. Each ctx is built
 * inside its memoized callback, so it sees exactly the bindings that render captured; the deps arrays
 * are FROZEN (they omit callbacks they read, as before).
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import { runCommand, type CommandCtx } from "../commands/dispatch.js";
import type { SlashMenuItem } from "../../slash/menu-items.js";
import { runSlashMenuAction, type SlashMenuActionCtx } from "../commands/slash-menu-actions.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import type {
  ChatEntry,
  CouncilMessage,
  CouncilMetaPatch,
  CouncilPhaseEvent,
  CouncilQuestionData,
  CouncilRoundRecord,
  CouncilStatusData,
  ResumeEntry,
} from "../../../types/index.js";
import type { BtwState } from "../../components/btw-overlay.js";
import type { PairSide } from "../../components/bubble-layout.js";
import type { TextareaRenderable } from "@opentui/core";
import type { DetachedAppender } from "../../streaming/detached-append.js";
import type { AskUserAskInfo } from "../../../orchestrator/ask-user.js";
import type { HaltChunk, ProductStatusCardData } from "../../../product-loop/types.js";
import type { ToastLevel } from "../../components/Toast.js";
import type { QueuedMessage } from "../../types.js";
import type { RoleStyle } from "../../components/role-palette.js";
import type { ApiKeyPromptState } from "../../modals/model-picker-modal.js";
import type { CompactProgress } from "../../../flow/compaction/progress.js";
import type { CouncilCardState } from "../../components/council-question-card.js";
import type { LiveUpdate } from "../../live-state.js";
import type { CustomSubagentConfig } from "../../../utils/settings-types.js";

export interface CommandDispatchParams {
  agent: Agent;
  agentRuntime: AgentModeRuntime | undefined;
  applyCouncilMetaPatch: (patch: CouncilMetaPatch) => void;
  applyCouncilRound: (rec: CouncilRoundRecord) => void;
  btwAbortRef: RefObject<AbortController | null>;
  btwStateRef: RefObject<BtwState | null>;
  clearInterCardHeartbeat: () => void;
  clearLiveTurnUi: () => void;
  collapseCouncilUi: () => void;
  councilDoneAtRef: RefObject<Map<string, number>>;
  finishTurnProcessing: () => void;
  getSide: (pairKey: string, speakerRole: string) => PairSide;
  handleExit: () => void;
  idealAutopilotStepRef: RefObject<
    (turn: { error?: string | null | undefined; transient?: boolean | undefined }) => void
  >;
  inputRef: RefObject<TextareaRenderable | null>;
  isProcessingRef: RefObject<boolean>;
  lastIdealIdeaRef: RefObject<string>;
  lastProductSprintNRef: RefObject<number | null>;
  makeLoopAppender: () => DetachedAppender;
  maybeStripCouncilContent: (raw: string) => string;
  messages: ChatEntry[];
  model: string;
  openAgentsModal: () => void;
  openAskUserCard: (info: AskUserAskInfo) => Promise<string>;
  openHaltCard: (halt: HaltChunk) => void;
  openJobsModal: () => void;
  openMcpModal: () => void;
  openSandboxPicker: () => void;
  openScheduleModal: () => void;
  openWalletPicker: () => void;
  originalIdealPromptRef: RefObject<string | null>;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  processMessage: (
    text: string,
    displayText?: string | undefined,
    images?: { path: string; mediaType: string; base64: string }[] | undefined,
    internalActivity?: boolean | "autopilot",
  ) => Promise<void>;
  pushToast: (level: ToastLevel, text: string) => void;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  refreshProvidersWithKey: () => Promise<void>;
  resetToNewSession: () => void;
  resolveStyle: (role: string) => RoleStyle;
  runUpdateFromUi: () => void;
  setApiKeyPrompt: Dispatch<SetStateAction<ApiKeyPromptState | null>>;
  setBtwState: Dispatch<SetStateAction<BtwState | null>>;
  setCompactRun: Dispatch<SetStateAction<{ progress: CompactProgress; startedAt: number } | null>>;
  setConnectModalIndex: Dispatch<SetStateAction<number>>;
  setCouncilCardStateSync: (
    v: CouncilCardState | ((prev: CouncilCardState | null) => CouncilCardState | null) | null,
  ) => void;
  setCouncilMessages: Dispatch<SetStateAction<CouncilMessage[]>>;
  setCouncilPhases: Dispatch<SetStateAction<CouncilPhaseEvent[]>>;
  setCouncilPlaceholders: Dispatch<
    SetStateAction<
      Map<
        string,
        {
          role: string;
          side: "left" | "right";
          color: string;
          variant: "leader" | "participant";
          detail?: string | undefined;
        }
      >
    >
  >;
  setCouncilStatuses: Dispatch<SetStateAction<CouncilStatusData[]>>;
  setIsProcessing: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setModel: Dispatch<SetStateAction<string>>;
  setModelPickerFocus: Dispatch<SetStateAction<"models" | "providers">>;
  setModelPickerIndex: Dispatch<SetStateAction<number>>;
  setModelSearchQuery: Dispatch<SetStateAction<string>>;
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
  setPreflightCardStateSync: (
    v: CouncilCardState | ((prev: CouncilCardState | null) => CouncilCardState | null) | null,
  ) => void;
  setProductStatus: Dispatch<SetStateAction<ProductStatusCardData | null>>;
  setQueuedMessages: Dispatch<SetStateAction<string[]>>;
  setSessionPickerIndex: (update: LiveUpdate<number>) => void;
  setSessionPickerList: Dispatch<SetStateAction<ResumeEntry[]>>;
  setShowConnectModal: Dispatch<SetStateAction<boolean>>;
  setShowModelPicker: Dispatch<SetStateAction<boolean>>;
  setShowSessionPicker: Dispatch<SetStateAction<boolean>>;
  setShowSlashMenuSync: (v: boolean | ((prev: boolean) => boolean)) => void;
  startInterCardHeartbeat: (label: string) => void;
  storeQuote: (pairKey: string, speakerRole: string, text: string) => void;
  subAgents: CustomSubagentConfig[];
  t: {
    readonly background: "#000000";
    readonly backgroundPanel: "#111111";
    readonly backgroundElement: "#1a1a1a";
    readonly border: "#333333";
    readonly borderActive: "#555555";
    readonly text: "#e0e0e0";
    readonly textMuted: "#666666";
    readonly textDim: "#444444";
    readonly primary: "#ffffff";
    readonly accent: "#5c9cf5";
    readonly composerCommand: "#22c55e";
    readonly subagentAccent: "#66d9c2";
    readonly selected: "#ffffff";
    readonly selectedBg: "#2a2a2a";
    readonly diffAdded: "#1e3a1e";
    readonly diffAddedFg: "#8adf8a";
    readonly diffAddedLineNum: "#3a6a3a";
    readonly diffRemoved: "#3a1e1e";
    readonly diffRemovedFg: "#df8a8a";
    readonly diffRemovedLineNum: "#6a3a3a";
    readonly diffContext: "#161616";
    readonly diffContextFg: "#999999";
    readonly diffLineNumber: "#555555";
    readonly diffHeader: "#1c1c1c";
    readonly diffHeaderFg: "#888888";
    readonly diffSeparator: "#1a1a1a";
    readonly diffSeparatorFg: "#555555";
    readonly mdHeading: "#e0e0e0";
    readonly mdBold: "#e8a465";
    readonly mdItalic: "#e5c07b";
    readonly mdCode: "#6abf6a";
    readonly mdCodeBlockBg: "#141414";
    readonly mdCodeBlockFg: "#c0c0c0";
    readonly mdLink: "#5c9cf5";
    readonly mdLinkText: "#d4a0d4";
    readonly mdHr: "#333333";
    readonly mdListBullet: "#666666";
    readonly planBorder: "#e5c07b";
    readonly planTitle: "#e5c07b";
    readonly planStepNum: "#e5c07b";
    readonly planStepTitle: "#e0e0e0";
    readonly planStepDesc: "#999999";
    readonly planStepFile: "#5c9cf5";
    readonly planQuestionText: "#e0e0e0";
    readonly planOptionDefault: "#888888";
    readonly planOptionSelected: "#e5c07b";
    readonly planOptionCheck: "#22c55e";
    readonly planInputBg: "#1a1a1a";
    readonly planInputText: "#e0e0e0";
    readonly planHint: "#555555";
    readonly queueBg: "#222222";
    readonly syntaxKeyword: "#c586c0";
    readonly syntaxControl: "#c586c0";
    readonly syntaxString: "#ce9178";
    readonly syntaxNumber: "#b5cea8";
    readonly syntaxBoolean: "#569cd6";
    readonly syntaxComment: "#6a9955";
    readonly syntaxFunction: "#dcdcaa";
    readonly syntaxType: "#4ec9b0";
    readonly syntaxBuiltin: "#4ec9b0";
    readonly syntaxProperty: "#9cdcfe";
    readonly syntaxVariable: "#9cdcfe";
    readonly syntaxOperator: "#d4d4d4";
    readonly syntaxPunct: "#808080";
    readonly syntaxRegex: "#d16969";
    readonly syntaxTag: "#569cd6";
    readonly syntaxAttr: "#9cdcfe";
    readonly overlay: "#000000cc";
    readonly councilLeaderBorder: "#666666";
    readonly councilSynthesisBorder: "#5c9cf5";
    readonly councilInfoCardBorder: "#4a4a4a";
    readonly councilInfoCardTitle: "#e5c07b";
    readonly councilInfoCardHeading: "#9cdcfe";
    readonly councilCostFg: "#00b7b7";
    readonly councilContested: "#e5c07b";
    readonly haltCardBorder: "#c0392b";
    readonly haltCardTitle: "#e74c3c";
    readonly haltCardDetail: "#999999";
    readonly haltCardOptionSelected: "#e5c07b";
    readonly haltCardOptionDefault: "#e0e0e0";
    readonly haltCardOptionDesc: "#999999";
    readonly haltCardHint: "#555555";
    readonly initFormBorder: "#22c55e";
    readonly initFormTitle: "#4ade80";
    readonly initFormLabel: "#9cdcfe";
    readonly initFormInput: "#e0e0e0";
    readonly initFormInputBg: "#1a1a1a";
    readonly initFormOptionSelected: "#e5c07b";
    readonly initFormOptionDefault: "#888888";
    readonly initFormHint: "#555555";
    readonly initFormSuccess: "#22c55e";
    readonly initFormError: "#e74c3c";
  };
}

export function useCommandDispatch(params: CommandDispatchParams) {
  const {
    agent,
    agentRuntime,
    applyCouncilMetaPatch,
    applyCouncilRound,
    btwAbortRef,
    btwStateRef,
    clearInterCardHeartbeat,
    clearLiveTurnUi,
    collapseCouncilUi,
    councilDoneAtRef,
    finishTurnProcessing,
    getSide,
    handleExit,
    idealAutopilotStepRef,
    inputRef,
    isProcessingRef,
    lastIdealIdeaRef,
    lastProductSprintNRef,
    makeLoopAppender,
    maybeStripCouncilContent,
    messages,
    model,
    openAgentsModal,
    openAskUserCard,
    openHaltCard,
    openJobsModal,
    openMcpModal,
    openSandboxPicker,
    openScheduleModal,
    openWalletPicker,
    originalIdealPromptRef,
    pendingCouncilQuestionRef,
    processMessage,
    pushToast,
    queuedMessagesRef,
    refreshProvidersWithKey,
    resetToNewSession,
    resolveStyle,
    runUpdateFromUi,
    setApiKeyPrompt,
    setBtwState,
    setCompactRun,
    setConnectModalIndex,
    setCouncilCardStateSync,
    setCouncilMessages,
    setCouncilPhases,
    setCouncilPlaceholders,
    setCouncilStatuses,
    setIsProcessing,
    setMessages,
    setModel,
    setModelPickerFocus,
    setModelPickerIndex,
    setModelSearchQuery,
    setPendingCouncilPreflight,
    setPendingCouncilQuestionSync,
    setPreflightCardStateSync,
    setProductStatus,
    setQueuedMessages,
    setSessionPickerIndex,
    setSessionPickerList,
    setShowConnectModal,
    setShowModelPicker,
    setShowSessionPicker,
    setShowSlashMenuSync,
    startInterCardHeartbeat,
    storeQuote,
    subAgents,
    t,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: getSide, resolveStyle, storeQuote are stable hooks/callbacks; adding them to deps would unnecessarily recreate handleCommand on each render
  const handleCommand = useCallback(
    (cmd: string): boolean => {
      // Bindings the extracted command handlers (app-logic/commands, flows) read. Built inside the memoized
      // callback so they are exactly the closures this render captured; the FROZEN deps array below decides.
      const ctx: CommandCtx = {
        agent,
        agentRuntime,
        applyCouncilMetaPatch,
        applyCouncilRound,
        btwAbortRef,
        btwStateRef,
        clearInterCardHeartbeat,
        clearLiveTurnUi,
        collapseCouncilUi,
        councilDoneAtRef,
        finishTurnProcessing,
        getSide,
        handleExit,
        idealAutopilotStepRef,
        isProcessingRef,
        lastIdealIdeaRef,
        lastProductSprintNRef,
        makeLoopAppender,
        maybeStripCouncilContent,
        messages,
        model,
        openAgentsModal,
        openAskUserCard,
        openHaltCard,
        openJobsModal,
        openMcpModal,
        openSandboxPicker,
        openScheduleModal,
        openWalletPicker,
        originalIdealPromptRef,
        pendingCouncilQuestionRef,
        processMessage,
        pushToast,
        queuedMessagesRef,
        refreshProvidersWithKey,
        resetToNewSession,
        resolveStyle,
        runUpdateFromUi,
        setApiKeyPrompt,
        setBtwState,
        setCompactRun,
        setConnectModalIndex,
        setCouncilCardStateSync,
        setCouncilMessages,
        setCouncilPhases,
        setCouncilPlaceholders,
        setCouncilStatuses,
        setIsProcessing,
        setMessages,
        setModel,
        setModelPickerFocus,
        setModelPickerIndex,
        setModelSearchQuery,
        setPendingCouncilPreflight,
        setPendingCouncilQuestionSync,
        setPreflightCardStateSync,
        setProductStatus,
        setQueuedMessages,
        setSessionPickerIndex,
        setSessionPickerList,
        setShowConnectModal,
        setShowModelPicker,
        setShowSessionPicker,
        startInterCardHeartbeat,
        storeQuote,
        subAgents,
        t,
      };
      return runCommand(cmd, ctx);
    },
    [
      agent,
      handleExit,
      openAgentsModal,
      openMcpModal,
      openSandboxPicker,
      openWalletPicker,
      openScheduleModal,
      openJobsModal,
      processMessage,
      pushToast,
      resetToNewSession,
      runUpdateFromUi,
      subAgents,
      model,
      messages.length,
      messages,
      setSessionPickerList,
      setSessionPickerIndex,
      setShowSessionPicker,
      openAskUserCard,
      refreshProvidersWithKey,
      // FROZEN (phase 2 keeps this array byte-identical; fixing it is a behaviour change, phase 3).
      // Read but omitted, so this callback can run with a stale copy of: agentRuntime,
      // applyCouncilMetaPatch, applyCouncilRound, clearInterCardHeartbeat, clearLiveTurnUi,
      // collapseCouncilUi, finishTurnProcessing, getSide, makeLoopAppender, maybeStripCouncilContent,
      // openHaltCard, resolveStyle, setCouncilCardStateSync, setPendingCouncilQuestionSync,
      // setPreflightCardStateSync, startInterCardHeartbeat, storeQuote, t (refs and useState setters
      // omitted too are stable).
    ],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: setConnectModalIndex, setShowConnectModal are stable setter/ref/callback from useTelegramRemnantState; deps kept byte-identical (hook-contract test)
  const handleSlashMenuSelect = useCallback(
    (item: SlashMenuItem) => {
      // Built inside the memoized callback: the bindings this render captured (deps below decide staleness).
      const ctx: SlashMenuActionCtx = {
        agent,
        handleCommand,
        handleExit,
        inputRef,
        isProcessingRef,
        messages,
        model,
        openJobsModal,
        openMcpModal,
        openSandboxPicker,
        openWalletPicker,
        processMessage,
        resetToNewSession,
        runUpdateFromUi,
        setCompactRun,
        setConnectModalIndex,
        setIsProcessing,
        setMessages,
        setModelPickerIndex,
        setModelSearchQuery,
        setSessionPickerIndex,
        setSessionPickerList,
        setShowConnectModal,
        setShowModelPicker,
        setShowSessionPicker,
        setShowSlashMenuSync,
      };
      return runSlashMenuAction(item, ctx);
    },
    [
      agent,
      handleExit,
      // `council` from the slash menu delegates to the typed-slash handler so
      // both entry points share one implementation — it must not close over a
      // stale one.
      handleCommand,
      // useCallback-stable, so listing it costs no extra re-creation — it only
      // stops the callback from closing over a stale one. tsc does not check
      // deps arrays, so the lint rule is the only thing watching for that drift.
      // (`maybeStripCouncilContent` left the list with the duplicate
      // `__COUNCIL__` branch that used to consume it.)
      runUpdateFromUi,
      model,
      messages,
      openMcpModal,
      openSandboxPicker,
      openWalletPicker,
      openJobsModal,
      processMessage,
      resetToNewSession,
      setShowSlashMenuSync,
      setModelPickerIndex,
      setModelSearchQuery,
      setShowModelPicker,
      setSessionPickerList,
      setSessionPickerIndex,
      setShowSessionPicker,
    ],
  );
  return { handleCommand, handleSlashMenuSelect };
}
