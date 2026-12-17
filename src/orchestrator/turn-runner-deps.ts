// TurnRunnerDepsBase — shared dependency surface extracted from
// `MessageProcessorDeps` (Phase 12.4) and `BatchTurnRunnerDeps` (Phase 12.5).
//
// Both turn-runner modules need the same minimum proxy onto Agent state for
// compaction, task delegation, and turn bookkeeping. Hoisting that overlap
// here lets both interfaces declare the relationship explicitly via
// `interface X extends TurnRunnerDepsBase` instead of duplicating the
// property list.
//
// Pure type module — no runtime code. Adding a member here requires bumping
// every concrete deps implementation in orchestrator.ts; removing one only
// affects the concrete implementations that still rely on it.

import type { ModelMessage } from "ai";
import type { BashTool } from "../tools/bash";
import type { AgentMode, TaskRequest, ToolResult, UsageSource } from "../types/index";
import type { LegacyProvider } from "./agent-options";
import type { CompactionSettings } from "./compaction";

/**
 * Shared base for turn-runner deps surfaces.
 *
 * Holds the properties that are identical across `MessageProcessorDeps`
 * (streaming path) and `BatchTurnRunnerDeps` (batch-API path):
 *   - Read-only state references the turn loop touches
 *   - Compaction delegators (per-turn + post-turn)
 *   - Task/delegation tool callbacks
 *   - Turn bookkeeping (append/discard/recordUsage)
 *   - Common scalar getters/setters (compactedThisTurn, providerOptionsShape)
 *
 * Path-specific members (PIL, hooks, council, batch client, etc.) stay on
 * the concrete deps interfaces.
 */
export interface TurnRunnerDepsBase {
  readonly requestHistory?: import("./request-history.js").RequestHistory;
  readonly planReviewBudget?: import("../workflow/review-budget.js").PlanReviewBudget;
  readonly executionRole?: import("./orchestration-policy.js").ExecutionRole;
  /** See AgentOptions.hasWakePoll: only the TUI main agent may use the `endTurn` dispatch flag. */
  readonly hasWakePoll?: boolean;
  readonly reasoningEffort?: import("../types/index").ReasoningEffort;
  // ---- Read-only state references ---------------------------------------
  /**
   * The conversation's current messages, read-only. Read it at use time: the
   * array is a frozen view that a later write replaces, never updates.
   */
  readonly messages: ReadonlyArray<ModelMessage>;
  getContextProtection?(): Promise<import("./working-context.js").ContextProtection>;
  readonly bash: BashTool;
  readonly mode: AgentMode;
  readonly maxToolRounds: number;
  readonly explicitStepLimit?: number;
  /** Absolute non-bumpable ceiling per turn — fires after the user bumps past maxToolRounds. */
  readonly hardMaxToolRounds: number;
  readonly schedules: import("../tools/schedule").ScheduleManager;
  readonly sendTelegramFile: ((filePath: string) => Promise<ToolResult>) | null;

  // ---- Scalar getters / setters -----------------------------------------
  getCompactedThisTurn(): boolean;
  setCompactedThisTurn(v: boolean): void;
  setLastProviderOptionsShape(shape: string | null): void;
  getCompactionStats(): { count: number; totalSaved: number };
  /**
   * Report this turn's cumulative tool-output chars (from the top-level cap)
   * so the Agent can reactively escalate the NEXT turn to an isolated
   * sub-session when the load proves heavy. Optional — batch path may omit it.
   * See reactive-delegation.ts.
   */
  reportTurnToolLoad?(chars: number): void;

  // ---- Compaction behavior delegators -----------------------------------
  getCompactionSettings(contextWindow?: number): CompactionSettings;
  compactForContext(
    provider: LegacyProvider,
    system: string,
    contextWindow: number,
    signal: AbortSignal,
    settings?: CompactionSettings,
    overflow?: boolean,
  ): Promise<boolean>;
  postTurnCompact(provider: LegacyProvider, system: string, contextWindow: number, signal: AbortSignal): Promise<void>;
  /**
   * Extend the absolute hard-cap ceiling when the turn is sustained by
   * auto-compaction (a productive long task, not a runaway). Optional — batch
   * path may omit it. Called from the tool-engine auto-recover branch after a
   * successful compaction so long tasks are not stranded by an over-tight hard
   * cap. See Agent.extendHardCeilingForAutoCompaction.
   */
  extendHardCeilingForAutoCompaction?(): void;

  // ---- Task / delegation tool callbacks ---------------------------------
  runTask(request: TaskRequest, signal?: AbortSignal): Promise<ToolResult>;
  runDelegation(request: TaskRequest, signal?: AbortSignal): Promise<ToolResult>;
  readDelegation(id: string, artifact?: import("../types/index.js").DelegationArtifactReadInput): Promise<ToolResult>;
  sendDelegation?(
    id: string,
    message: string,
    replyTo: string | undefined,
    toolCallId: string,
    signal?: AbortSignal,
    writeScope?: string[],
  ): Promise<ToolResult>;
  acceptDelegation?(input: import("../types/index.js").DelegationAcceptanceInput): Promise<ToolResult>;
  startCouncil?(input: { topic: string; reason: string; context: string; outputContract: string }): Promise<ToolResult>;
  startPlanReview?: import("../workflow/async-plan-review.js").AsyncPlanReviewHost["startPlanReview"];
  readPlanReview?: import("../workflow/async-plan-review.js").AsyncPlanReviewHost["readPlanReview"];
  /** Host-recorded evidence of the session's finished workers, for the FLOW verify council. */
  verifyWorkerEvidence?: () => Promise<string>;
  /** Host-measured deliverable facts and refusals (commits, tracked files, fidelity probe) for the completion/verify gate. */
  deliverableReport?: () => Promise<import("./deliverable-gate.js").DeliverableReport | null>;
  listDelegations(): Promise<ToolResult>;
  killDelegation(id: string): Promise<ToolResult>;

  // ---- Turn bookkeeping --------------------------------------------------
  appendCompletedTurn(userMessage: ModelMessage, assistantMessages: ModelMessage[]): void;
  discardAbortedTurn(userMessage: ModelMessage): void;
  /** An in-stream compaction rewrote history: the next call's cache miss is expected (cache-break detector). */
  noteDeliberateCompaction?(): void;
  recordUsage(
    usage:
      | {
          totalTokens?: number;
          inputTokens?: number;
          outputTokens?: number;
          cacheReadTokens?: number;
          cacheCreationTokens?: number;
        }
      | undefined,
    source?: UsageSource,
    model?: string,
    /** O1 — providerOptions shape of this call, threaded per event (see Agent.recordUsage). */
    providerOptionsShape?: string | null,
  ): void;
}
