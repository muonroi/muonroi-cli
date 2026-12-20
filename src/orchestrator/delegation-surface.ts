/**
 * One job: turn the model's worker, council and plan-review tool calls into DelegationManager
 * launches, reads, acceptances and kills — refusing what the role, mode or capacity forbids and
 * firing the Subagent and Task hooks. Moved from orchestrator.ts (Agent split phase 4). Every
 * Agent read goes through the late-bound host, so `vi.spyOn(agent, "runDelegation" | "runTaskRequest"
 * | "startCouncil" | …)` still intercepts the calls these functions make back into the Agent.
 */

import type { executeEventHooks } from "../hooks/index";
import type {
  SubagentStartHookInput,
  SubagentStopHookInput,
  TaskCompletedHookInput,
  TaskCreatedHookInput,
} from "../hooks/types";
import { getModelInfo } from "../models/registry.js";
import { loadKeyForProvider } from "../providers/keychain.js";
import {
  authModeForModel,
  createProviderFactoryAsync,
  detectProviderForModel,
  hasProviderFactory,
} from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import { logInteraction } from "../storage/index.js";
import type { BashTool } from "../tools/bash";
import type {
  AgentMode,
  DelegationAcceptanceInput,
  SessionInfo,
  SubagentStatus,
  TaskRequest,
  ToolResult,
  UsageSource,
} from "../types/index";
import { logger } from "../utils/logger.js";
import type { LegacyProvider } from "./agent-options";
import type { CrossTurnDedup } from "./cross-turn-dedup.js";
import type { DelegationManager } from "./delegations";
import type { ExecutionRole } from "./orchestration-policy.js";
import { validateWorkerSelection } from "./orchestration-policy.js";
import type { PermissionState } from "./permission-state.js";
import type { ReadPathBudget } from "./read-path-budget.js";
import { withStreamRetry } from "./retry-stream.js";
import { StreamRunner, type StreamRunnerDeps } from "./stream-runner.js";
import type { ModelTaskKind } from "./sub-agent-model-tier.js";
import type { runTaskRequestBatchWith } from "./task-request-batch.js";
import { surfaceWorkerGrounding } from "./worker-grounding.js";

/** `startCouncil`'s input (mirrors the delegation tool's arguments). */
export interface CouncilLaunchInput {
  topic: string;
  reason: string;
  context: string;
  outputContract: string;
}

/** The Agent as the delegation surface sees it: fields read at call time, methods as closures. */
export interface DelegationSurfaceHost {
  readonly mode: AgentMode;
  readonly executionRole: ExecutionRole;
  readonly provider: LegacyProvider | null;
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly apiKey: string | null;
  readonly maxToolRounds: number;
  readonly maxTokens: number;
  readonly batchApi: boolean;
  readonly bash: BashTool;
  readonly session: SessionInfo | null;
  readonly delegations: DelegationManager;
  readonly _helperParentSessionId: string | null;
  readonly permission: PermissionState;
  readonly _crossTurnDedup: CrossTurnDedup | null;
  readonly _readBudget: ReadPathBudget | null;
  _currentCallId: string;
  _lastProviderOptionsShape: string | null;
  _initOAuthProvider(): Promise<void>;
  requireProvider(): LegacyProvider;
  _resolveModelForTask(task: ModelTaskKind): string;
  recordUsage(
    usage: Parameters<StreamRunnerDeps["recordUsage"]>[0],
    source?: UsageSource,
    model?: string,
    shape?: string | null,
  ): void;
  getPromptCacheSessionId(): string | undefined;
  runTaskRequestBatch(args: Parameters<typeof runTaskRequestBatchWith>[1]): Promise<ToolResult>;
  runTaskRequest(
    request: TaskRequest,
    onActivity?: (detail: string) => void,
    abortSignal?: AbortSignal,
  ): Promise<ToolResult>;
  runDelegation(request: TaskRequest, abortSignal?: AbortSignal, nativeTask?: boolean): Promise<ToolResult>;
  waitForDelegation(id: string, signal?: AbortSignal): Promise<ToolResult>;
  killDelegation(id: string): Promise<ToolResult>;
  fireHook(
    input: Parameters<typeof executeEventHooks>[0],
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof executeEventHooks>>>;
  hookFailed(event: string): (err: unknown) => void;
  emitSubagentStatus(status: SubagentStatus | null): void;
  workerAuthFanoutRefusal(modelId: string | undefined): Promise<string | null>;
  parallelDelegationRefusal(): Promise<string | null>;
  delegationCapacityNote(): Promise<string | null>;
}

/** The options DelegationManager launches a worker, council or plan review with. */
export type WorkerLaunchSettings = Parameters<DelegationManager["start"]>[1];

/**
 * The settings a worker launches with — one place for what used to be three copied literals.
 * A delegate (`request` given) gets the request's round cap, the batch flag, and the request
 * model's provider and auth mode, with main's key only when that model is on main's provider.
 * A council or plan review (no request) runs on main's model and credentials. Both launch at
 * the user's permission mode (never an /ideal elevation) and never carry the "oauth" sentinel.
 */
export function workerLaunchSettings(host: DelegationSurfaceHost, request?: TaskRequest): WorkerLaunchSettings {
  const base = {
    model: host.modelId,
    sandboxMode: host.bash.getSandboxMode(),
    sandboxSettings: host.bash.getSandboxSettings(),
    maxToolRounds: request?.maxToolRounds ?? host.maxToolRounds,
    maxTokens: host.maxTokens,
  };
  if (!request)
    return {
      ...base,
      permissionMode: host.permission.workerMode,
      workerAuthMode: authModeForModel(host.modelId),
      workerProviderId: host.providerId,
      workerApiKey: host.apiKey !== "oauth" ? (host.apiKey ?? undefined) : undefined,
    };
  return {
    ...base,
    batchApi: host.batchApi,
    permissionMode: host.permission.workerMode,
    workerProviderId: request.modelId ? getModelInfo(request.modelId)?.provider : undefined,
    workerAuthMode: request.modelId ? authModeForModel(request.modelId) : undefined,
    workerApiKey:
      request.modelId && getModelInfo(request.modelId)?.provider === host.providerId && host.apiKey !== "oauth"
        ? (host.apiKey ?? undefined)
        : undefined,
  };
}

/**
 * Run a sub-agent task by spawning a child `streamText` session.
 *
 * Phase 12.3 — body extracted to `StreamRunner` (`./stream-runner.ts`).
 * This method now builds the DI dep set and delegates to
 * `StreamRunner.run()`. Public signature is unchanged so all callers
 * (`runTask`, `tools/registry`, batch path, council path) work as before.
 */
export async function runTaskRequest(
  host: DelegationSurfaceHost,
  request: TaskRequest,
  onActivity?: (detail: string) => void,
  abortSignal?: AbortSignal,
): Promise<ToolResult> {
  // Background jobs enter here without processMessage's auth initialization.
  await host._initOAuthProvider();
  if (request.modelId && !(globalThis as Record<string, unknown>).__muonroiMockModel) {
    const workerProvider = detectProviderForModel(request.modelId);
    if (!hasProviderFactory(workerProvider)) {
      const key = await loadKeyForProvider(workerProvider).catch((err) => {
        logger.file("warn", "orchestrator", "Worker provider API key unavailable; checking OAuth", {
          provider: workerProvider,
          error: err instanceof Error ? err.message : String(err),
        });
        return undefined;
      });
      await createProviderFactoryAsync(workerProvider, key ? { apiKey: key } : {});
    }
  }
  const provider = host.requireProvider();
  const deps: StreamRunnerDeps = {
    resolveModelForTask: (task) => host._resolveModelForTask(task),
    getModelId: () => host.modelId,
    getPermissionMode: () => host.permission.workerMode,
    getProviderId: () => host.providerId,
    getBash: () => host.bash,
    getMaxToolRounds: () => host.maxToolRounds,
    getMaxTokens: () => host.maxTokens,
    isBatchApiEnabled: () => host.batchApi,
    getCrossTurnDedup: () => host._crossTurnDedup,
    getReadBudget: () => host._readBudget,
    recordUsage: (usage, source, model, shape) => host.recordUsage(usage, source, model, shape),
    setCurrentCallId: (id) => {
      host._currentCallId = id;
    },
    setLastProviderOptionsShape: (shape) => {
      host._lastProviderOptionsShape = shape;
    },
    getSessionId: () => host.session?.id,
    getPromptCacheSessionId: () => host.getPromptCacheSessionId(),
    runTaskRequestBatch: (args) => host.runTaskRequestBatch(args),
  };
  const runner = new StreamRunner(deps);
  return runner.run(request, onActivity, abortSignal);
}

export async function runTask(
  host: DelegationSurfaceHost,
  request: TaskRequest,
  abortSignal?: AbortSignal,
): Promise<ToolResult> {
  if (host.mode !== "agent" && request.agent !== "explore")
    return { success: false, output: "worker_role_refused: ask/plan mode permits read-only exploration only." };
  if (host.executionRole === "orchestrator") {
    try {
      request = await validateWorkerSelection(request, host.provider ? host.providerId : undefined, host.modelId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.file("warn", "orchestrator", "Worker dispatch refused", { error: message });
      return { success: false, output: message };
    }
    const authRefusal = await host.workerAuthFanoutRefusal(request.modelId);
    if (authRefusal) return { success: false, output: authRefusal };
  }
  if (host.executionRole === "orchestrator" || request.background || request.reviewOf) {
    const started = await host.runDelegation(request, abortSignal, true);
    if (!started.success || request.background === true || !started.delegation) return started;
    return host.waitForDelegation(started.delegation.id, abortSignal);
  }
  const startInput: SubagentStartHookInput = {
    hook_event_name: "SubagentStart",
    agent_type: request.agent,
    description: request.description,
    session_id: host.session?.id,
    cwd: host.bash.getCwd(),
  };
  await host.fireHook(startInput, abortSignal).catch(host.hookFailed("SubagentStart"));

  let result: ToolResult;
  try {
    result = await withStreamRetry(
      () =>
        host.runTaskRequest(
          request,
          (detail) => {
            if (abortSignal?.aborted) return;
            host.emitSubagentStatus({
              agent: request.agent,
              description: request.description,
              detail,
            });
          },
          abortSignal,
        ),
      {
        signal: abortSignal,
        onRetry: (info) => {
          // Emit harness telemetry
          try {
            const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
              | { emitEvent: (e: unknown) => void }
              | undefined;
            _ar?.emitEvent({
              t: "event",
              kind: "stream-retry",
              ...info,
            });
          } catch {
            /* best-effort */
          }
          try {
            if (host.session) {
              logInteraction(host.session.id, "stream_retry", {
                data: {
                  attempt: info.attempt,
                  maxAttempts: info.maxAttempts,
                  errorName: info.errorName,
                  errorMessage: info.errorMessage.slice(0, 200),
                  nextDelayMs: info.nextDelayMs,
                },
              });
            }
          } catch {
            /* fail-open */
          }
        },
      },
    );
  } finally {
    host.emitSubagentStatus(null);
  }

  const stopInput: SubagentStopHookInput = {
    hook_event_name: "SubagentStop",
    agent_type: request.agent,
    description: request.description,
    success: result.success,
    session_id: host.session?.id,
    cwd: host.bash.getCwd(),
  };
  await host.fireHook(stopInput, abortSignal).catch(host.hookFailed("SubagentStop"));

  return result;
}

export async function runDelegation(
  host: DelegationSurfaceHost,
  request: TaskRequest,
  abortSignal?: AbortSignal,
  nativeTask = false,
): Promise<ToolResult> {
  if (host.mode !== "agent" && request.agent !== "explore")
    return { success: false, output: "worker_role_refused: ask/plan mode permits read-only exploration only." };
  if (host.executionRole === "orchestrator") {
    try {
      request = await validateWorkerSelection(request, host.provider ? host.providerId : undefined, host.modelId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.file("warn", "orchestrator", "Background dispatch refused", { error: message });
      return { success: false, output: message };
    }
  }
  const taskCreatedInput: TaskCreatedHookInput = {
    hook_event_name: "TaskCreated",
    agent_type: request.agent,
    description: request.description,
    session_id: host.session?.id,
    cwd: host.bash.getCwd(),
  };
  await host.fireHook(taskCreatedInput, abortSignal).catch(host.hookFailed("TaskCreated"));

  let result: ToolResult;
  try {
    if (abortSignal?.aborted) {
      return { success: false, output: "[Cancelled]" };
    }

    // CLI half of the fan-out rule: the system prompt tells the agent the
    // same limit (applyRateLimitRule), this enforces it. Past it, extra agents
    // only queue on — or 429 against — the one shared account budget.
    const refusal = await host.parallelDelegationRefusal();
    if (refusal) return { success: false, output: refusal };

    const start = nativeTask
      ? host.delegations.startTask.bind(host.delegations)
      : host.delegations.start.bind(host.delegations);
    result = await start(request, workerLaunchSettings(host, request));
    if (result.success) {
      const note = await host.delegationCapacityNote();
      if (note) result = { ...result, output: `${result.output ?? ""}\n${note}` };
    }
  } catch (err: unknown) {
    if (abortSignal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    result = {
      success: false,
      output: `Delegation failed: ${msg}`,
    };
  }

  // A native worker receipt acknowledges launch; completion belongs to the child.
  if (nativeTask) return result;
  const taskCompletedInput: TaskCompletedHookInput = {
    hook_event_name: "TaskCompleted",
    agent_type: request.agent,
    description: request.description,
    success: result.success,
    session_id: host.session?.id,
    cwd: host.bash.getCwd(),
  };
  await host.fireHook(taskCompletedInput, abortSignal).catch(host.hookFailed("TaskCompleted"));

  return result;
}

export async function readDelegation(
  host: DelegationSurfaceHost,
  id: string,
  artifact?: import("../types/index.js").DelegationArtifactReadInput,
): Promise<ToolResult> {
  try {
    if (artifact?.toolCallId)
      return host.delegations.readToolArtifact(
        id,
        artifact.toolCallId,
        artifact.resultVersion,
        artifact.offset,
        artifact.maxChars,
      );
    const read = await host.delegations.readResult(
      id,
      !host._helperParentSessionId || host.session?.id === host._helperParentSessionId,
      artifact && (artifact.offset !== undefined || artifact.maxChars !== undefined)
        ? { offset: artifact.offset, maxChars: artifact.maxChars }
        : undefined,
    );
    surfaceWorkerGrounding(read.output, id);
    return read;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn("orchestrator", "Failed to read delegation result", { id, error: msg });
    return {
      success: false,
      output: `Failed to read delegation: ${msg}`,
    };
  }
}

export async function acceptDelegation(
  host: DelegationSurfaceHost,
  input: DelegationAcceptanceInput,
): Promise<ToolResult> {
  if (
    host.executionRole !== "orchestrator" ||
    (host._helperParentSessionId && host.session?.id !== host._helperParentSessionId)
  )
    return { success: false, output: "Only the owning main may accept implementation evidence." };
  return host.delegations.accept(input);
}

export async function startCouncil(host: DelegationSurfaceHost, input: CouncilLaunchInput): Promise<ToolResult> {
  if (host.executionRole !== "orchestrator")
    return { success: false, output: "Only main may convene a background council." };
  const refusal = await host.parallelDelegationRefusal();
  if (refusal) return { success: false, output: refusal };
  return host.delegations.startCouncil(input, workerLaunchSettings(host));
}

export async function startPlanReview(
  host: DelegationSurfaceHost,
  input: import("../workflow/async-plan-review.js").PlanReviewDispatch,
  signal?: AbortSignal,
): Promise<ToolResult> {
  signal?.throwIfAborted();
  if (host.executionRole !== "orchestrator")
    return { success: false, output: "Only main may dispatch a native background plan review." };
  const refusal = await host.parallelDelegationRefusal();
  if (refusal) return { success: false, output: refusal };
  return host.delegations.startPlanReview(input, workerLaunchSettings(host), signal);
}

export async function readPlanReview(
  host: DelegationSurfaceHost,
  input: import("../workflow/async-plan-review.js").PlanReviewRead,
): Promise<import("../workflow/async-plan-review.js").CompletedPlanReview> {
  if (host.executionRole !== "orchestrator") throw new Error("Only main may complete a native plan review.");
  return host.delegations.readPlanReview(input);
}

export async function listDelegations(host: DelegationSurfaceHost): Promise<ToolResult> {
  try {
    const delegations = await host.delegations.list();
    if (delegations.length === 0) {
      return {
        success: true,
        output: "No delegations found for this project.",
      };
    }

    const lines = delegations.map((delegation) => {
      const title = delegation.description || delegation.id;
      const delivery =
        delegation.deliveryStatus === "acknowledged" ? "delivered" : (delegation.deliveryStatus ?? "pending");
      const acknowledgement = !delegation.resultVersion
        ? "not_ready"
        : delegation.deliveryStatus === "acknowledged"
          ? "acknowledged"
          : "pending";
      const details = [
        delegation.summary,
        ...(delegation.failureKind ? [`failureKind=${delegation.failureKind}`] : []),
        ...(delegation.effects ? [`effects=${JSON.stringify(delegation.effects)}`] : []),
        ...(delegation.writtenPaths ? [`writtenPaths=${JSON.stringify(delegation.writtenPaths)}`] : []),
        ...(delegation.writeConflictPaths
          ? [`writeConflictPaths=${JSON.stringify(delegation.writeConflictPaths)} (file changed since worker read)`]
          : []),
        ...(delegation.writeScope !== undefined
          ? [`writeScopeVersion=${delegation.writeScopeVersion} writeScope=${JSON.stringify(delegation.writeScope)}`]
          : []),
        ...(delegation.resultVersion ? [`resultVersion=${delegation.resultVersion}`] : []),
      ];
      return `- \`${delegation.id}\` [execution=${delegation.status}] [delivery=${delivery}] [ack=${acknowledgement}] ${title}\n  ${details.join("\n  ")}`;
    });

    return {
      success: true,
      output: `## Delegations\n\n${lines.join("\n")}`,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      output: `Failed to list delegations: ${msg}`,
    };
  }
}

export async function killDelegation(host: DelegationSurfaceHost, id: string): Promise<ToolResult> {
  try {
    return await host.delegations.kill(id);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      output: `Failed to terminate delegation: ${msg}`,
    };
  }
}

/** Stop a background job from the /jobs view: a delegation id or a shell process id. */
export async function stopBackgroundJob(
  host: DelegationSurfaceHost,
  job: { delegationId?: string; processId?: number },
): Promise<ToolResult> {
  if (job.delegationId) return host.killDelegation(job.delegationId);
  if (job.processId !== undefined) return host.bash.stopProcess(job.processId);
  return { success: false, output: "No background job given." };
}
