// worker-toolset.ts — one job: build and wrap the worker's native tool set. Creates the builtins
// with the worker's hooks (write scope, gate observations, owner messaging), gates the explore
// shell behind the mutation gate, layers the wrappers (cumulative cap → cross-turn dedup → read
// budget → repeat refusal), and finalizes the grant (no ask_user on a job, nothing on a tool-less
// runtime, owner-approval gate, evidence recording, tool budget). Moved from StreamRunner.setup;
// never imports stream-runner.ts.

import type { ToolSet } from "ai";
import type { getProviderCapabilities } from "../providers/capabilities.js";
import type { ResolvedModelRuntime } from "../providers/runtime.js";
import type { BashTool } from "../tools/bash";
import { createBuiltinTools } from "../tools/registry.js";
import type { WorkerWriteScope } from "../tools/worker-write-scope.js";
import type { AgentMode, TaskRequest } from "../types/index";
import { logger } from "../utils/logger.js";
import type { PermissionMode } from "../utils/permission-mode.js";
import { getSubAgentBudgetChars } from "../utils/settings";
import { isFlowHardGateEnabled } from "../workflow/flags.js";
import { evaluateMutationGate } from "../workflow/mutation-gate.js";
import { wrapToolSetWithDedup } from "./cross-turn-dedup.js";
import { appendWorkerMessage, waitForWorkerReply } from "./delegation-mailbox.js";
import { loadDelegation } from "./delegations.js";
import { wrapToolSetWithReadBudget } from "./read-path-budget.js";
import { wrapToolSetWithRepeatRefusal } from "./repeat-failure-refusal.js";
import type { StreamRunnerDeps } from "./stream-runner-types.js";
import { wrapToolSetWithCap, wrapWorkerToolBudget } from "./sub-agent-cap.js";
import type { TaskContext } from "./task-context.js";
import { combineAbortSignals } from "./tool-utils";
import { gateWorkerTools } from "./worker-approval.js";
import { WorkerEvidence } from "./worker-grounding.js";
import type { WorkerApprove } from "./worker-setup-workspace.js";
import { readScopedDelegationScope, runScopedDelegationWrite } from "./worker-write-authorization.js";

/**
 * The worker's builtin tools. `getToolSet` reads the worker's FINAL tool set lazily (setup's
 * `childTools` after every filter and wrapper), never the set at creation time.
 */
export function createWorkerNativeTools(
  request: TaskRequest,
  deps: Pick<StreamRunnerDeps, "getSessionId">,
  {
    childBash,
    childMode,
    scoped,
    retainWorkerBashOutput,
    gateObservations,
    getToolSet,
    taskContext,
    childModelId,
    signal,
  }: {
    childBash: BashTool;
    childMode: AgentMode;
    scoped: WorkerWriteScope | undefined;
    retainWorkerBashOutput: (id: string, output: string) => boolean;
    gateObservations: string[];
    getToolSet: () => ToolSet;
    taskContext: TaskContext;
    childModelId: string;
    signal?: AbortSignal;
  },
): ToolSet {
  return createBuiltinTools(childBash, childMode, {
    executionRole: "worker",
    retainWorkerBashOutput,
    writeScope: request.writeScope,
    boundWriteScope: scoped,
    runScopedWrite:
      scoped && request.artifactJobPath
        ? (operation) => runScopedDelegationWrite(request.artifactJobPath!, operation)
        : undefined,
    currentWriteScope:
      scoped && request.artifactJobPath ? () => readScopedDelegationScope(request.artifactJobPath!) : undefined,
    onGateViolation: (observation) => gateObservations.push(observation),
    getToolSet,
    taskContext,
    modelId: childModelId,
    sessionId: deps.getSessionId(),
    workerMessage: request.artifactJobPath
      ? async (kind, message, toolCallId, waitForReply, timeoutMs, abortSignal) => {
          try {
            const sent = await appendWorkerMessage(request.artifactJobPath!, kind, message, toolCallId, timeoutMs);
            if (kind === "question" && waitForReply)
              return await waitForWorkerReply(
                request.artifactJobPath!,
                sent.id,
                combineAbortSignals(signal, abortSignal),
              );
            return {
              success: true,
              output: `messageId=${sent.id} sequence=${sent.sequence} status=running sentTo=main`,
            };
          } catch (err) {
            logger.file("warn", "orchestrator", "Worker message failed", {
              jobPath: request.artifactJobPath,
              error: String(err),
            });
            return {
              success: false,
              output: `worker_message_refused: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }
      : undefined,
  });
}

/** Explore keeps a shell, but it cannot route around the main session's locked plan gate. */
export function gateExploreShell(
  childBaseToolsRaw: ToolSet,
  { isExplore, topBash }: { isExplore: boolean; topBash: BashTool },
): void {
  // Explore mode still has a shell. Research cannot use it to route around
  // the originating main session's locked plan gate (ea7378aab8f8).
  const shellTool = childBaseToolsRaw.bash;
  if (isExplore && shellTool?.execute) {
    const executeShell = shellTool.execute;
    shellTool.execute = async (input, context) => {
      const gate = evaluateMutationGate(topBash.getCwd(), {
        toolName: "bash",
        hardGateEnabled: isFlowHardGateEnabled(),
      });
      if (gate.blocked) return gate.reason;
      return executeShell(input, context);
    };
  }
}

/** Layer the per-invocation wrappers: cumulative cap → cross-turn dedup → read budget → repeat refusal. */
export function layerWorkerToolWrappers(
  childBaseToolsRaw: ToolSet,
  deps: Pick<StreamRunnerDeps, "getCrossTurnDedup" | "getReadBudget">,
): { subAgentCap: ReturnType<typeof wrapToolSetWithCap>; childBaseTools: ToolSet } {
  // Wrap with the cumulative cap so the sub-agent's tool loop cannot
  // accumulate unbounded tool_result tokens. See sub-agent-cap.ts for the
  // tiered compression schedule. The cap is per-invocation; each sub-agent
  // gets a fresh budget.
  const subAgentCapBudget = getSubAgentBudgetChars();
  const subAgentCap = wrapToolSetWithCap(childBaseToolsRaw, {
    maxCumulativeChars: subAgentCapBudget,
    maxHardRefusals: 5,
    // Opt-out toggle (default ON). The cap dedups identical tool outputs by
    // content hash; set MUONROI_SUBAGENT_CAP_DEDUP=0 to disable. Used by the
    // B3 compaction E2E, where the harness re-processes each tool result and
    // the self-dedup would otherwise collapse distinct reads into pointer
    // stubs before cumulative history can grow enough to trigger compaction.
    dedupRepeatOutputs: process.env.MUONROI_SUBAGENT_CAP_DEDUP !== "0",
  });
  // Phase C3: layer cross-turn dedup ON TOP of the per-invocation cap. The
  // cap sees raw output (for accurate cumulative accounting); dedup sees
  // the already-trimmed output that will actually reach the model.
  // Outermost: an identical repeat of a call that just failed is refused
  // before it runs (repeat-failure-refusal.ts), state per invocation.
  const childBaseTools = wrapToolSetWithRepeatRefusal(
    wrapToolSetWithReadBudget(wrapToolSetWithDedup(subAgentCap.tools, deps.getCrossTurnDedup()), deps.getReadBudget()),
  );
  return { subAgentCap, childBaseTools };
}

/** The final grant: job/runtime drops, the owner-approval gate, evidence recording, tool budget. */
export function finalizeWorkerTools(
  grantedTools: ToolSet,
  request: TaskRequest,
  deps: Pick<StreamRunnerDeps, "getPermissionMode">,
  {
    taskCaps,
    childRuntime,
    permissionMode,
    approve,
    signal,
    subAgentCap,
  }: {
    taskCaps: ReturnType<typeof getProviderCapabilities>;
    childRuntime: ResolvedModelRuntime;
    permissionMode: PermissionMode | undefined;
    approve: WorkerApprove;
    signal?: AbortSignal;
    subAgentCap: ReturnType<typeof wrapToolSetWithCap>;
  },
): { childTools: ToolSet; workerEvidence: WorkerEvidence | undefined } {
  let childTools = grantedTools;
  if (request.artifactJobPath) delete childTools.ask_user;
  if (!taskCaps.supportsClientTools(childRuntime.modelInfo)) childTools = {};
  childTools = gateWorkerTools(
    childTools,
    request.artifactJobPath
      ? async () => {
          const record = await loadDelegation(request.artifactJobPath!);
          if (record.status !== "running")
            throw new Error("permission_required: worker is terminal; tool did not execute.");
          return record.permissionMode ?? permissionMode;
        }
      : async () => deps.getPermissionMode?.(),
    approve,
    signal,
  );
  // Observe what the worker's tools actually returned (outermost wrapper, so
  // only calls that really executed are recorded) to ground its final answer.
  const workerEvidence = request.artifactJobPath && !request.reviewOf ? new WorkerEvidence() : undefined;
  if (workerEvidence) childTools = workerEvidence.wrap(childTools);
  childTools = wrapWorkerToolBudget(childTools, subAgentCap.state);
  return { childTools, workerEvidence };
}
