/**
 * hooks/use-turn-runner.ts — one job: run turns: start a new session, run one agent turn into the transcript
 * (processMessage, published through processMessageRef for code declared earlier) and send the startup
 * initial message once a key is available.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import { groupToolEntries } from "../../utils/group-tool-entries.js";
import { initialPlanQuestionsState, type PlanQuestionsState } from "../../plan";
import type { RunTurnCtx } from "../turn/run-turn-ctx.js";
import { runTurn } from "../turn/run-turn.js";
import type { ActiveTurnState, PasteBlock, QueuedMessage } from "../../types.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import type {
  AgentMode,
  ChatEntry,
  CouncilInfoCard,
  CouncilMessage,
  CouncilMetaPatch,
  CouncilPhaseEvent,
  CouncilQuestionData,
  CouncilRoundRecord,
  CouncilStatusData,
  Plan,
  TaskListSnapshot,
  ToolCall,
  ToolResult,
} from "../../../types/index.js";
import type { PairSide } from "../../components/bubble-layout.js";
import type { HaltChunk } from "../../../product-loop/types.js";
import type { ToastLevel } from "../../components/Toast.js";
import type { RoleStyle } from "../../components/role-palette.js";
import type { CouncilCardState } from "../../components/council-question-card.js";
import type { LiveUpdate } from "../../live-state.js";

export interface TurnRunnerParams {
  activeRunIdRef: RefObject<number>;
  activeTurnRef: RefObject<ActiveTurnState | null>;
  agent: Agent;
  agentRuntime: AgentModeRuntime | undefined;
  appendLiveLocalText: (text: string) => void;
  appendLiveToolResult: (toolCall: ToolCall, toolResult: ToolResult) => void;
  applyCouncilMetaPatch: (patch: CouncilMetaPatch) => void;
  applyCouncilRound: (rec: CouncilRoundRecord) => void;
  applyLocalAssistantDelta: (delta: string) => void;
  beginLiveTurn: (turn: Omit<ActiveTurnState, "latestAssistantText" | "flushedAssistantChars">) => void;
  clearInterCardHeartbeat: () => void;
  clearLiveTurnUi: () => void;
  closeCurrentToolGroup: () => void;
  collapseCouncilUi: () => void;
  contentAccRef: RefObject<string>;
  coordinatorRef: RefObject<any>;
  councilDoneAtRef: RefObject<Map<string, number>>;
  finalizeActiveTurn: ({
    wasInterrupted,
    hadError,
  }?: {
    wasInterrupted?: boolean | undefined;
    hadError?: boolean | undefined;
  }) => void;
  flushPendingAssistantMessage: () => void;
  getSide: (pairKey: string, speakerRole: string) => PairSide;
  hasApiKey: boolean;
  idealAutopilotStepRef: RefObject<
    (turn: { error?: string | null | undefined; transient?: boolean | undefined }) => void
  >;
  initialMessage: any;
  interruptedRunIdRef: RefObject<number | null>;
  isProcessingRef: RefObject<boolean>;
  lastReasoningRenderTimeRef: RefObject<number>;
  maybeStripCouncilContent: (raw: string) => string;
  modeInfoRef: RefObject<{ id: AgentMode; label: string; color: string }>;
  modelRef: RefObject<string>;
  openHaltCard: (halt: HaltChunk) => void;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  processedInitial: RefObject<boolean>;
  processMessageRef: RefObject<
    (
      text: string,
      displayText?: string | undefined,
      internalActivity?: boolean | "autopilot" | undefined,
    ) => void | Promise<void>
  >;
  pushToast: (level: ToastLevel, text: string) => void;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  reasoningAccRef: RefObject<string>;
  reasoningStartRef: RefObject<number | null>;
  replacePasteBlocks: (next: PasteBlock[]) => void;
  resolveStyle: (role: string) => RoleStyle;
  scrollToBottom: () => void;
  sessionTitle: string | null;
  /** src/index.ts's EE-yield setter, passed in: app-logic modules never import src/index (boundary test). */
  setActiveEeYield: RunTurnCtx["setActiveEeYield"];
  setActivePlan: Dispatch<SetStateAction<Plan | null>>;
  setApiKeyError: Dispatch<SetStateAction<string | null>>;
  setCouncilCardStateSync: (
    v: CouncilCardState | ((prev: CouncilCardState | null) => CouncilCardState | null) | null,
  ) => void;
  setCouncilInfoCards: Dispatch<SetStateAction<CouncilInfoCard[]>>;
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
  setExpandedMessages: Dispatch<SetStateAction<Set<number>>>;
  setIsProcessing: Dispatch<SetStateAction<boolean>>;
  setLastReasoningElapsedMs: Dispatch<SetStateAction<number>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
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
  setPqs: (update: LiveUpdate<PlanQuestionsState>) => void;
  setPreflightCardStateSync: (
    v: CouncilCardState | ((prev: CouncilCardState | null) => CouncilCardState | null) | null,
  ) => void;
  setQueuedMessages: Dispatch<SetStateAction<string[]>>;
  setReasoningActive: Dispatch<SetStateAction<boolean>>;
  setSessionId: Dispatch<SetStateAction<string | null>>;
  setSessionTitle: Dispatch<SetStateAction<string | null>>;
  setShowApiKeyModal: Dispatch<SetStateAction<boolean>>;
  setStreamReasoning: Dispatch<SetStateAction<string>>;
  setTaskListSnapshot: Dispatch<SetStateAction<TaskListSnapshot | null>>;
  showApiKeyModalRef: RefObject<boolean>;
  showLiveToolCalls: (toolCalls: ToolCall[]) => void;
  storeQuote: (pairKey: string, speakerRole: string, text: string) => void;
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
  taskListClearTimerRef: RefObject<NodeJS.Timeout | null>;
}

export function useTurnRunner(params: TurnRunnerParams) {
  const {
    activeRunIdRef,
    activeTurnRef,
    agent,
    agentRuntime,
    appendLiveLocalText,
    appendLiveToolResult,
    applyCouncilMetaPatch,
    applyCouncilRound,
    applyLocalAssistantDelta,
    beginLiveTurn,
    clearInterCardHeartbeat,
    clearLiveTurnUi,
    closeCurrentToolGroup,
    collapseCouncilUi,
    contentAccRef,
    coordinatorRef,
    councilDoneAtRef,
    finalizeActiveTurn,
    flushPendingAssistantMessage,
    getSide,
    hasApiKey,
    idealAutopilotStepRef,
    initialMessage,
    interruptedRunIdRef,
    isProcessingRef,
    lastReasoningRenderTimeRef,
    maybeStripCouncilContent,
    modeInfoRef,
    modelRef,
    openHaltCard,
    pendingCouncilQuestionRef,
    processedInitial,
    processMessageRef,
    pushToast,
    queuedMessagesRef,
    reasoningAccRef,
    reasoningStartRef,
    replacePasteBlocks,
    resolveStyle,
    scrollToBottom,
    sessionTitle,
    setActiveEeYield,
    setActivePlan,
    setApiKeyError,
    setCouncilCardStateSync,
    setCouncilInfoCards,
    setCouncilMessages,
    setCouncilPhases,
    setCouncilPlaceholders,
    setCouncilStatuses,
    setExpandedMessages,
    setIsProcessing,
    setLastReasoningElapsedMs,
    setMessages,
    setPendingCouncilPreflight,
    setPendingCouncilQuestionSync,
    setPqs,
    setPreflightCardStateSync,
    setQueuedMessages,
    setReasoningActive,
    setSessionId,
    setSessionTitle,
    setShowApiKeyModal,
    setStreamReasoning,
    setTaskListSnapshot,
    showApiKeyModalRef,
    showLiveToolCalls,
    storeQuote,
    t,
    taskListClearTimerRef,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const resetToNewSession = useCallback(() => {
    const snapshot = agent.startNewSession();
    setMessages(groupToolEntries(snapshot?.entries ?? []));
    setExpandedMessages(new Set());
    activeTurnRef.current = null;
    clearLiveTurnUi();
    setSessionTitle(snapshot?.session.title ?? null);
    setSessionId(snapshot?.session.id ?? agent.getSessionId());
    setActivePlan(null);
    setPqs(initialPlanQuestionsState());
    replacePasteBlocks([]);
    queuedMessagesRef.current = [];
    setQueuedMessages([]);
  }, [agent, clearLiveTurnUi, replacePasteBlocks, setPqs]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: getSide, resolveStyle, storeQuote are stable hooks/callbacks that do not need to be in the dep array — adding them would cause unnecessary re-creation of processMessage on every render
  const processMessage = useCallback(
    async (
      text: string,
      displayText?: string,
      images?: Array<{ path: string; mediaType: string; base64: string }>,
      // true = hidden host turn (background wake); "autopilot" = host turn that stays visible in the transcript.
      internalActivity: boolean | "autopilot" = false,
    ) => {
      // Built inside the memoized callback: the bindings this render captured (deps below decide staleness).
      const ctx: RunTurnCtx = {
        activeRunIdRef,
        activeTurnRef,
        agent,
        agentRuntime,
        appendLiveLocalText,
        appendLiveToolResult,
        applyCouncilMetaPatch,
        applyCouncilRound,
        applyLocalAssistantDelta,
        beginLiveTurn,
        clearInterCardHeartbeat,
        closeCurrentToolGroup,
        collapseCouncilUi,
        contentAccRef,
        coordinatorRef,
        councilDoneAtRef,
        finalizeActiveTurn,
        flushPendingAssistantMessage,
        getSide,
        idealAutopilotStepRef,
        interruptedRunIdRef,
        isProcessingRef,
        lastReasoningRenderTimeRef,
        maybeStripCouncilContent,
        modeInfoRef,
        modelRef,
        openHaltCard,
        pendingCouncilQuestionRef,
        processMessageRef,
        pushToast,
        reasoningAccRef,
        reasoningStartRef,
        resolveStyle,
        scrollToBottom,
        sessionTitle,
        setActiveEeYield,
        setApiKeyError,
        setCouncilCardStateSync,
        setCouncilInfoCards,
        setCouncilMessages,
        setCouncilPhases,
        setCouncilPlaceholders,
        setCouncilStatuses,
        setIsProcessing,
        setLastReasoningElapsedMs,
        setMessages,
        setPendingCouncilPreflight,
        setPendingCouncilQuestionSync,
        setPreflightCardStateSync,
        setReasoningActive,
        setSessionTitle,
        setShowApiKeyModal,
        setStreamReasoning,
        setTaskListSnapshot,
        showApiKeyModalRef,
        showLiveToolCalls,
        storeQuote,
        t,
        taskListClearTimerRef,
      };
      await runTurn(text, displayText, images, internalActivity, ctx);
    },
    [
      agent,
      appendLiveToolResult,
      appendLiveLocalText,
      applyLocalAssistantDelta,
      beginLiveTurn,
      closeCurrentToolGroup,
      finalizeActiveTurn,
      scrollToBottom,
      sessionTitle,
      showLiveToolCalls,
      flushPendingAssistantMessage,
      pushToast,
      // FROZEN (phase 2 keeps this array byte-identical; fixing it is a behaviour change, phase 3).
      // Read but omitted, so a turn can run with a stale copy of: agentRuntime, applyCouncilMetaPatch,
      // applyCouncilRound, clearInterCardHeartbeat, collapseCouncilUi, getSide, maybeStripCouncilContent,
      // openHaltCard, resolveStyle, setCouncilCardStateSync, setPendingCouncilQuestionSync,
      // setPreflightCardStateSync, storeQuote, t (refs and useState setters omitted too are stable).
    ],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    if (initialMessage && hasApiKey && !processedInitial.current) {
      processedInitial.current = true;
      processMessage(initialMessage);
    }
  }, [hasApiKey, initialMessage, processMessage]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    processMessageRef.current = (text, displayText, internalActivity) =>
      processMessage(text, displayText, undefined, internalActivity);
  }, [processMessage]);
  return { resetToNewSession, processMessage };
}
