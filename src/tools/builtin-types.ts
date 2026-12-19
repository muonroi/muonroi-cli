/**
 * One job: the options contract between the hosts that build a turn's tool set
 * (orchestrator, sub-agents, council) and the builtin tool registry.
 */

import type { ToolSet } from "ai";
import type { AskUserAskInfo } from "../orchestrator/ask-user.js";
import type { ExecutionRole } from "../orchestrator/orchestration-policy.js";
import type { TaskContext } from "../orchestrator/task-context.js";
import type { TaskRequest, ToolResult } from "../types/index.js";
import type { PlanReviewBudget } from "../workflow/review-budget.js";
import type { FileResult } from "./file.js";
import type { GateCatalog } from "./run-gate.js";
import type { WorkerWriteScope } from "./worker-write-scope.js";

export interface ToolRegistryOpts {
  writeScope?: string[];
  boundWriteScope?: WorkerWriteScope;
  runScopedWrite?: (operation: (scope: WorkerWriteScope) => Promise<FileResult>) => Promise<FileResult>;
  /** run_gate: current host scope (durable jobs re-read their record); defaults to boundWriteScope. */
  currentWriteScope?: () => Promise<WorkerWriteScope>;
  /** run_gate: host observation sink for out-of-scope effects / failed detection. */
  onGateViolation?: (observation: string) => void;
  /** run_gate: precomputed catalog (tests); defaults to resolveGateCatalog(cwd). */
  gateCatalog?: GateCatalog;
  /** Final permitted set for this child; never borrow the parent's global inventory. */
  getToolSet?: () => ToolSet;
  executionRole?: ExecutionRole;
  /** Orchestrator agent runs inside the TUI auto-wake poll; only then is `endTurn` offered on dispatches. */
  hasWakePoll?: boolean;
  credentialedProvider?: import("../providers/types.js").ProviderId;
  /** Live worker inventory ids (workerModelIds); task/delegate modelId becomes this enum. */
  workerModelIds?: readonly string[];
  /** Orchestrator model; worker_models lists only models that cost less (workerCostCeiling). */
  orchestratorModelId?: string;
  taskContext?: TaskContext;
  runTask?: (request: TaskRequest, abortSignal?: AbortSignal) => Promise<ToolResult>;
  runDelegation?: (request: TaskRequest, abortSignal?: AbortSignal) => Promise<ToolResult>;
  readDelegation?: (
    id: string,
    artifact?: import("../types/index.js").DelegationArtifactReadInput,
  ) => Promise<ToolResult>;
  sendDelegation?: (
    id: string,
    message: string,
    replyTo: string | undefined,
    toolCallId: string,
    signal?: AbortSignal,
    writeScope?: string[],
  ) => Promise<ToolResult>;
  workerMessage?: (
    kind: "progress" | "question",
    message: string,
    toolCallId: string,
    waitForReply: boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<ToolResult>;
  acceptDelegation?: (input: import("../types/index.js").DelegationAcceptanceInput) => Promise<ToolResult>;
  startCouncil?: (input: {
    topic: string;
    reason: string;
    context: string;
    outputContract: string;
  }) => Promise<ToolResult>;
  startPlanReview?: import("../workflow/async-plan-review.js").AsyncPlanReviewHost["startPlanReview"];
  readPlanReview?: import("../workflow/async-plan-review.js").AsyncPlanReviewHost["readPlanReview"];
  /** Host-recorded evidence of the session's finished workers, for the FLOW verify council. */
  verifyWorkerEvidence?: () => Promise<string>;
  /** Host-measured deliverable facts and refusals (commits, tracked files, fidelity probe) for the completion/verify gate. */
  deliverableReport?: () => Promise<import("../orchestrator/deliverable-gate.js").DeliverableReport | null>;
  listDelegations?: () => Promise<ToolResult>;
  killDelegation?: (id: string) => Promise<ToolResult>;
  modelId?: string;
  /** L1 model depth tier — gates flow_plan_review registration. */
  depthTier?: "quick" | "standard" | "heavy";
  consultParentSession?: (question: string) => Promise<string>;
  /**
   * When false, the 3 vision-proxy tools (analyze_image, ask_vision_proxy,
   * list_vision_cache) are omitted even for vision-proxy models. Used by the
   * orchestrator to drop them on pure-text turns with no image involvement
   * (see src/tools/vision-gate.ts). Defaults to true (include them) so every
   * other caller keeps its current behaviour. todo_write is never affected.
   */
  includeVisionTools?: boolean;
  /**
   * Phase 4R: session id used to key the bash canonical-repeat detector
   * state across multiple createBuiltinTools() rebuilds within the same
   * agent session. When omitted, each registry instance gets its own
   * isolated state (legacy per-closure behaviour).
   */
  sessionId?: string;
  planReviewBudget?: PlanReviewBudget;
  runDebate?: import("../workflow/workflow-tools.js").FlowWorkflowToolOpts["runDebate"];
  /**
   * When true, the `convene_council` tool is registered so the agent can
   * convene the multi-model council on demand mid-turn. Set by the tool-engine
   * only when the council is actually usable for this session
   * (`configuredRoleCount >= getAutoCouncilMinRoles()`); omitted/false → the
   * tool is absent so the model never calls a council that cannot convene.
   */
  councilConfigured?: boolean;
  /** Optional turn-local background information; never waits for PIL. */
  readPilContext?: () => ToolResult;
  /**
   * When provided, the `ask_user` tool is registered so the agent can ask the
   * human a question mid-turn and receive their answer AS the tool result. The
   * handler blocks until the human responds (or dismisses). Omitted (headless
   * with no answerer) → the tool is absent, so the model never calls a card
   * that can never be answered.
   */
  askUser?: (info: AskUserAskInfo) => Promise<string>;
  resolveAskUserJobTitle?: (id: string) => Promise<string | undefined>;
  /** Retain the original text before trimming a worker's command result. */
  retainWorkerBashOutput?: (toolCallId: string, output: string) => boolean;
  /**
   * Feature B2 — when provided, the `enter_ideal` tool is registered so the agent
   * can request entry into /ideal product-loop mode after the user agreed to start
   * building what was discussed. The callback records a pending request on the
   * orchestrator; the top-level loop is dispatched AFTER the current turn's tool
   * phase completes (the tool cannot stream the loop itself). Omitted → tool absent.
   */
  enterIdeal?: (idea: string) => void;
}
