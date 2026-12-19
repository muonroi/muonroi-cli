/**
 * One job: declare the view of the Agent that the user-turn modules (turn-driver.ts and
 * the steps it sequences) read and write. Types only. The Agent builds it in `turnHost()`
 * from accessors and closures, so every read and write reaches the Agent at use time: a
 * forked child turn sees the child session and model, and `vi.spyOn(agent, …)` on a
 * closure-backed method keeps working.
 */

import type { ModelMessage } from "ai";
import type { SessionStore } from "../storage/index.js";
import type { BashTool } from "../tools/bash";
import type { AgentMode, SessionInfo, StreamChunk } from "../types/index";
import type { PlanReviewBudget } from "../workflow/review-budget.js";
import type { AbortContext } from "./abort.js";
import type { ProcessMessageObserver } from "./agent-options";
import type { ConversationState } from "./conversation-state.js";
import type { ProductLoopFlowPayload } from "./council-flows.js";
import type { DelegationManager } from "./delegations";
import type { MessageProcessorDeps } from "./message-processor.js";
import type { ExecutionRole } from "./orchestration-policy.js";

export interface TurnHost {
  // ---- Agent fields the turn writes (get/set accessors) --------------------
  session: SessionInfo | null;
  modelId: string;
  abortController: AbortController | null;
  _helperParentSessionId: string | null;
  _helperParentCwd: string | null;
  _delegationLedgerRestorePending: boolean;
  _steersInFlight: string[];
  _planReviewAllowance: { owner: string | undefined; cwd: string; budget: PlanReviewBudget } | undefined;
  _pendingEnterIdeal: { idea: string } | null;

  // ---- Agent fields the turn reads ------------------------------------------
  readonly conversation: ConversationState;
  readonly sessionStore: SessionStore | null;
  readonly bash: BashTool;
  readonly mode: AgentMode;
  readonly executionRole: ExecutionRole;
  readonly externalAbortContext: AbortContext | null;
  readonly delegations: DelegationManager;
  readonly _lastTurnToolChars: number;
  readonly steerRestore: ((texts: string[]) => void) | null;

  // ---- Agent methods (closures, so spies on the Agent apply) ----------------
  _buildMessageProcessorDeps(): MessageProcessorDeps;
  _buildRecentTurnsSummary(): string | null;
  estimateConversationChars(): number;
  yieldIdealAutopilot(reason: "user_message" | "user_interrupt"): void;
  runProductLoopV1(
    payload: ProductLoopFlowPayload,
    options?: { observer?: ProcessMessageObserver; userModelMessage?: ModelMessage },
  ): AsyncGenerator<StreamChunk, void, unknown>;
}

/** `Agent.processMessage`'s images (mirrors its inline parameter type). */
export type TurnImages = Array<{ path: string; mediaType: string; base64: string }>;

/** `Agent.processMessage`'s turn options (mirrors its inline parameter type). */
export interface TurnOptions {
  /** Host-started and hidden from the transcript (background wake). */
  internalActivity?: boolean;
  /** Host-started `/ideal` autopilot turn: visible in the transcript, not the user's. */
  autopilotContinuation?: boolean;
  /** `/ideal start|resume` itself: the user's turn, which owns the autopilot it just armed. */
  idealAutopilotOwner?: boolean;
}
