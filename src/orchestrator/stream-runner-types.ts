// stream-runner-types.ts — one job: the contract between StreamRunner and its host (the deps it
// calls back into and the prepared call setup() hands to runStream). Re-exported from
// stream-runner.ts; the worker-* modules import it here so they never import stream-runner.ts.

import type { ModelMessage, ToolSet } from "ai";
import type { ResolvedModelRuntime } from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import type { BashTool } from "../tools/bash";
import type { AgentMode, TaskRequest, ToolResult } from "../types/index";
import type { PermissionMode } from "../utils/permission-mode.js";
import type { CrossTurnDedup } from "./cross-turn-dedup.js";
import type { ReadPathBudget } from "./read-path-budget.js";
import type { SubAgentCapState } from "./sub-agent-cap.js";
import type { TaskContext } from "./task-context.js";
import type { WorkerEvidence } from "./worker-grounding.js";

/**
 * Dependency callbacks the StreamRunner needs to reach back into Agent state
 * without holding a circular reference. Mirrors the CouncilManager DI pattern.
 */
export interface StreamRunnerDeps {
  getPermissionMode?(): PermissionMode;
  /** Resolve a specific task tier's model id (uses Agent's role config). */
  resolveModelForTask(task: "compact" | "explore" | "general" | "title" | "verify"): string;
  /** Top-level model id (for routed_from telemetry). */
  getModelId(): string;
  /** Top-level provider id fallback when child runtime has no explicit provider. */
  getProviderId(): ProviderId;
  /** Top-level Bash tool (cwd + sandbox baseline). */
  getBash(): BashTool;
  /** Cap on tool rounds inside a sub-agent loop. */
  getMaxToolRounds(): number;
  /** Top-level max output tokens (capped to 8192 for sub-agents). */
  getMaxTokens(): number;
  /** Whether the batch API is enabled (delegates to Agent.runTaskRequestBatch). */
  isBatchApiEnabled(): boolean;
  /** Cross-turn dedup wrapper (C3). */
  getCrossTurnDedup(): CrossTurnDedup | null;
  /** Per-session read-path budget enforcer. */
  getReadBudget(): ReadPathBudget | null;
  /** Record usage event (C1 cache split happens in onFinish). */
  recordUsage(
    usage: {
      totalTokens?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
    },
    source: "task",
    model?: string,
    /** O1 — providerOptions shape of this sub-agent call, threaded per event. */
    providerOptionsShape?: string | null,
  ): void;
  /** Set the current call id (for forensics correlation). */
  setCurrentCallId(id: string): void;
  /** Persist the last providerOptions shape (O1 forensics). */
  setLastProviderOptionsShape(shape: string | null): void;
  /**
   * Current session id, used to derive a stable openai.promptCacheKey for the
   * sub-agent (F1 parity with the top-level turn). Returns undefined for
   * headless one-shot requests with no persisted session.
   */
  getSessionId(): string | undefined;
  /**
   * Session id used ONLY to derive the sub-agent promptCacheKey. Detached
   * workers have no session, so the host supplies a seed here. Falls back to
   * getSessionId() when absent.
   */
  getPromptCacheSessionId?: () => string | undefined;
  /**
   * Delegate to Agent.runTaskRequestBatch when batchApi is enabled. Returning
   * the call signature inline keeps StreamRunner from importing the orchestrator.
   */
  runTaskRequestBatch(args: {
    request: TaskRequest;
    childMessages: ModelMessage[];
    childSystem: string;
    childRuntime: ResolvedModelRuntime;
    childTools: ToolSet;
    maxSteps: number;
    initialDetail: string;
    /** Cap dedup ledger for this invocation — the batch loop compacts too, and
     *  a pointer whose payload that compaction elided is a dead pointer. */
    subAgentCapState: SubAgentCapState;
    onActivity?: (detail: string) => void;
    signal?: AbortSignal;
  }): Promise<ToolResult>;
}

/**
 * Shape produced by `setup()` — everything `runStream()` needs to make the
 * `streamText` call. Exported for unit tests that exercise setup in isolation.
 */
export interface PreparedSubAgentCall {
  taskContext?: TaskContext;
  request: TaskRequest;
  agentKey: string;
  childMode: AgentMode;
  childBash: BashTool;
  childRuntime: ResolvedModelRuntime;
  childSystem: string;
  childMessages: ModelMessage[];
  childTools: ToolSet;
  /**
   * Per-turn providerOptions for the sub-agent streamText call. Built via
   * buildTurnProviderOptions so it carries the session-derived
   * openai.promptCacheKey (F1) on top of resolve-time defaults — not the bare
   * childRuntime.providerOptions, which has no cache key.
   */
  childProviderOptions?: Record<string, unknown>;
  initialDetail: string;
  lastActivity: string;
  maxSteps: number;
  closeMcp?: () => Promise<void>;
  /**
   * The cumulative cap's own dedup ledger for this invocation. runStream needs
   * it so the B3 compactor can invalidate pointers whose payload it just elided
   * — the cap mints `[dup of call #N …]` pointers and cannot otherwise learn
   * that prepareStep removed the anchor from the model's view.
   */
  subAgentCapState: SubAgentCapState;
  /** True when caller should short-circuit to runTaskRequestBatch. */
  useBatchApi: boolean;
  reviewEvidence?: import("../types/index.js").ReviewToolEvidence[];
  artifactFailure?: { error?: string };
  /** run_gate observations: out-of-scope changes detected (not prevented) during a gate. */
  gateObservations?: string[];
  /** Delegated (non-review) workers: tool evidence the final answer is grounded against. */
  workerEvidence?: WorkerEvidence;
}

/**
 * Failure or short-circuit detected during setup (unknown agent, computer
 * agent on tool-less runtime). When present, the caller returns this directly
 * without running the stream.
 */
export interface SetupShortCircuit {
  kind: "short-circuit";
  result: ToolResult;
  closeMcp?: () => Promise<void>;
}

export type SetupOutcome = { kind: "prepared"; prepared: PreparedSubAgentCall } | SetupShortCircuit;
