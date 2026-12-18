import type { ModelMessage } from "ai";
import type { getModelInfo } from "../models/registry.js";
import type { resolveModelRuntime } from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import type { SessionStore } from "../storage/index.js";
import type { SessionInfo, StreamChunk, SubagentStatus } from "../types/index";
import type { PermissionMode } from "../utils/permission-mode.js";
import type { AbortContext } from "./abort.js";
import type { LegacyProvider, ProcessMessageObserver } from "./agent-options";
import type { AskUserAskInfo } from "./ask-user.js";
import type { ConversationState } from "./conversation-state.js";
import type { CouncilManager } from "./council-manager.js";
import type { CrossTurnDedup } from "./cross-turn-dedup.js";
import type { PendingCallsLog } from "./pending-calls.js";
import type { ReadPathBudget } from "./read-path-budget.js";
import type { SafetyOverrideAskInfo, SafetyOverrideVerdict } from "./safety-askcard.js";
import type { ToolApprovalAskInfo, ToolApprovalVerdict } from "./tool-approval.js";
import type { ToolLoopCapAsk } from "./tool-loop-cap.js";
import type { TurnRunnerDepsBase } from "./turn-runner-deps.js";

/**
 * Dependency surface the MessageProcessor needs to reach back into Agent
 * state without holding a circular reference. `messages` is a read-only view;
 * writes go through `conversation` so messages and seqs stay aligned. Method
 * callbacks delegate to Agent private methods.
 */
export interface MessageProcessorDeps extends TurnRunnerDepsBase {
  readonly isSubSession?: boolean;
  // ---- Read/write state references --------------------------------------
  // (messages, bash, mode, maxToolRounds, schedules, sendTelegramFile inherited)
  /** The conversation (messages + seqs). Every write goes through its methods. */
  readonly conversation: ConversationState;
  /** Session bookkeeping. */
  readonly session: SessionInfo | null;
  readonly sessionStore: SessionStore | null;
  readonly modelId: string;
  readonly providerId: ProviderId;
  readonly batchApi: boolean;
  readonly permissionMode: PermissionMode;
  readonly externalAbortContext: AbortContext | null;
  readonly pendingCalls: PendingCallsLog | null;
  readonly councilManager: CouncilManager;
  readonly crossTurnDedup: CrossTurnDedup | null;
  readonly readBudget: ReadPathBudget | null;
  readonly priorWarningIdsInSession: Set<string>;
  readonly sessionEEGuidance: Map<string, { toolName: string; message: string; why: string; confidence: number }>;
  readonly flowReady: Promise<void> | null;

  // ---- Scalar getters / setters -----------------------------------------
  getAbortController(): AbortController | null;
  setAbortController(ctrl: AbortController | null): void;
  getSessionStartHookFired(): boolean;
  setSessionStartHookFired(v: boolean): void;
  getPlanContext(): string | null;
  setPlanContext(v: string | null): void;
  getResumeDigest(): string | null;
  setResumeDigest(v: string | null): void;
  getActiveRunId(): string | null;
  getPendingCwdNote(): string | null;
  setPendingCwdNote(v: string | null): void;
  setPilActive(v: boolean): void;
  setPilEnrichmentDelta(n: number): void;
  setCurrentCallId(id: string): void;
  setLastPromptBreakdown(
    b: {
      systemChars: number;
      staticPrefixChars: number;
      dynamicSuffixChars: number;
      playwrightGuidanceChars: number;
      messagesChars: number;
      messagesCount: number;
      toolsChars: number;
      toolsCount: number;
    } | null,
  ): void;
  setTurnUserGoalExcerpt(v: string): void;
  setTurnAssistantReasoning(v: string): void;
  appendTurnAssistantReasoning(delta: string): void;
  getTurnAssistantReasoning(): string;
  setPriorWarningIdsInSession(s: Set<string>): void;
  setMessages(messages: ModelMessage[]): void;

  // ---- Behavior delegators ----------------------------------------------
  requireProvider(): LegacyProvider;
  emitSubagentStatus(status: SubagentStatus | null): void;
  consultParentSession?: (question: string) => Promise<string>;
  fireHook(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{
    blocked: boolean;
    blockingErrors: Array<{ command: string; stderr: string }>;
    preventContinuation: boolean;
    additionalContexts: string[];
    results: import("../hooks/types.js").HookResult[];
    eeMatches: import("../hooks/types.js").EEMatchEntry[];
  }>;
  consumeBackgroundNotifications(): Promise<string[]>;
  initOAuthProvider(): Promise<void>;
  buildRecentTurnsSummary(): string | null;
  estimateProjectSize(): "small" | "medium" | "large" | null;
  countFilesTouched(): number;
  /**
   * Host approval for a tool call that must be confirmed (safe mode: main's own
   * read_file/grep). Awaited inside the tool's execute so the turn continues
   * with the real result or a denial result — see tool-approval.ts.
   */
  askToolApproval?: (info: ToolApprovalAskInfo, signal?: AbortSignal) => Promise<ToolApprovalVerdict>;
  /**
   * Tool-loop cap askcard hook (Claude-Code-style "continue?" prompt).
   *
   * Fires when the streamText loop reaches `maxToolRounds`. Returning
   * `"continue"` raises the cap by `bumpBy` and lets the loop run; `"stop"`
   * halts gracefully (no error). When undefined the loop hard-stops as before
   * — preserves backward compat for batch / headless paths that have no UI to
   * surface the askcard.
   */
  /**
   * Live-queue steering drain (UI-provided). Returns and CLEARS any messages
   * the user typed while this turn is streaming, so prepareStep can inject them
   * mid-turn. Undefined / returns [] → no steering (legacy deferred queue).
   */
  drainSteerMessages?: () => { text: string }[];
  appendMidTurnMessages?: (msgs: ModelMessage[]) => void;
  askToolLoopContinue?: ToolLoopCapAsk;
  /** Safety override handler — invoked when a tool call is blocked by the safety filter. */
  askSafetyOverride?: (info: SafetyOverrideAskInfo) => Promise<SafetyOverrideVerdict>;
  /** ask_user handler — invoked when the model calls the `ask_user` tool; resolves the human's answer. */
  askUser?: (info: AskUserAskInfo) => Promise<string>;
  resolveAskUserJobTitle?: (id: string) => Promise<string | undefined>;
  /** Feature B2 — enter_ideal handler; records a pending product-loop request on the orchestrator. */
  enterIdeal?: (idea: string) => void;
  runCouncilV2(
    userMessage: string,
    opts: {
      skipClarification: boolean;
      infrastructure?: boolean;
      observer?: ProcessMessageObserver;
      userModelMessage: ModelMessage;
      /** Agent-convened run: no human to answer the launch / preflight / escalation cards. */
      suppressPreDebateCards?: boolean;
      /** Agent-convened run: the CLI must not hardcode what happens after the debate. */
      suppressPostDebate?: boolean;
      /** Gate A — thread the main turn's already-classified scopeKind so runCouncil skips a redundant self-classify round-trip. */
      externalTopic?: boolean;
      skipPil?: boolean;
      synthesisOutputContract?: string;
      /** R35 — "fixed" marks a workflow contract council (RunCouncilOptions.languagePolicy). */
      languagePolicy?: "fixed";
      /** F3 — the run's council record (carries `degraded`), handed over before persistence. */
      onCouncilRecord?: import("../council/index.js").RunCouncilOptions["onCouncilRecord"];
      abortSignal?: AbortSignal;
    },
  ): AsyncGenerator<StreamChunk, void, unknown>;
  processMessage(
    userMessage: string,
    observer?: ProcessMessageObserver,
    images?: Array<{ path: string; mediaType: string; base64: string }>,
  ): AsyncGenerator<StreamChunk, void, unknown>;
  processMessageBatchTurn(args: {
    userModelMessage: ModelMessage;
    userEnrichedMessage: ModelMessage;
    observer?: ProcessMessageObserver;
    provider: LegacyProvider;
    subagents: unknown[];
    system: string;
    runtime: ReturnType<typeof resolveModelRuntime>;
    modelInfo: ReturnType<typeof getModelInfo>;
    signal: AbortSignal;
  }): AsyncGenerator<StreamChunk, void, unknown>;
}

// Additional types
export interface ToolEngineArgs {
  /** Typed so a write to the read-only `deps.messages` view fails tsc; writes go through `deps.conversation`. */
  deps: MessageProcessorDeps;
  [key: string]: any;
}
