/**
 * turn/run-turn-ctx.ts — one job: declare the bindings runTurn reads (kept apart from turn/run-turn.ts so
 * each file stays readable; the type only).
 */
import type { AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { PairSide } from "../../components/bubble-layout.js";
import type { CouncilCardState } from "../../components/council-question-card.js";
import type { RoleStyle } from "../../components/role-palette.js";
import type { ToastLevel } from "../../components/Toast.js";
import type { ActiveTurnState } from "../../types.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import type { HaltChunk } from "../../../product-loop/types.js";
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
  TaskListSnapshot,
  ToolCall,
  ToolResult,
} from "../../../types/index";
import type { StreamChunk } from "../../../types/index";

export interface RunTurnCtx {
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
  closeCurrentToolGroup: () => void;
  collapseCouncilUi: () => void;
  contentAccRef: RefObject<string>;
  /** The Telegram-remnant turn coordinator (a pass-through stub): runTurn only calls `run`. */
  coordinatorRef: RefObject<{ run: (fn: () => Promise<void>) => Promise<void> }>;
  councilDoneAtRef: RefObject<Map<string, number>>;
  finalizeActiveTurn: ({ wasInterrupted, hadError }?: { wasInterrupted?: boolean; hadError?: boolean }) => void;
  flushPendingAssistantMessage: () => void;
  getSide: (pairKey: string, speakerRole: string) => PairSide;
  idealAutopilotStepRef: RefObject<(turn: { error?: string | null; transient?: boolean }) => void>;
  interruptedRunIdRef: RefObject<number | null>;
  isProcessingRef: RefObject<boolean>;
  lastReasoningRenderTimeRef: RefObject<number>;
  maybeStripCouncilContent: (raw: string) => string;
  modeInfoRef: RefObject<{ id: AgentMode; label: string; color: string }>;
  modelRef: RefObject<string>;
  openHaltCard: (halt: HaltChunk) => void;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  processMessageRef: RefObject<
    (text: string, displayText?: string, internalActivity?: boolean | "autopilot") => Promise<void> | void
  >;
  pushToast: (level: ToastLevel, text: string) => void;
  reasoningAccRef: RefObject<string>;
  reasoningStartRef: RefObject<number | null>;
  resolveStyle: (role: string) => RoleStyle;
  scrollToBottom: () => void;
  sessionTitle: string | null;
  setActiveEeYield: (fn: ((chunk: StreamChunk) => void) | null) => void;
  setApiKeyError: Dispatch<SetStateAction<string | null>>;
  setCouncilCardStateSync: (
    v: CouncilCardState | null | ((prev: CouncilCardState | null) => CouncilCardState | null),
  ) => void;
  setCouncilInfoCards: Dispatch<SetStateAction<CouncilInfoCard[]>>;
  setCouncilMessages: Dispatch<SetStateAction<CouncilMessage[]>>;
  setCouncilPhases: Dispatch<SetStateAction<CouncilPhaseEvent[]>>;
  setCouncilPlaceholders: Dispatch<
    SetStateAction<
      Map<
        string,
        { role: string; side: "left" | "right"; color: string; variant: "participant" | "leader"; detail?: string }
      >
    >
  >;
  setCouncilStatuses: Dispatch<SetStateAction<CouncilStatusData[]>>;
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
      participants: Array<{ role: string; model: string }>;
      researchNeeded: boolean;
    } | null>
  >;
  setPendingCouncilQuestionSync: (v: CouncilQuestionData | null) => void;
  setPreflightCardStateSync: (
    v: CouncilCardState | null | ((prev: CouncilCardState | null) => CouncilCardState | null),
  ) => void;
  setReasoningActive: Dispatch<SetStateAction<boolean>>;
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
