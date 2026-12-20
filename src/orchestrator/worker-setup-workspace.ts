// worker-setup-workspace.ts — one job: prepare the worker's workspace (the owner-approval
// channel, the child cwd, the bound write scope, the verify sandbox with its bootstrap approval,
// and the child shell). Moved from StreamRunner.setup; never imports stream-runner.ts.

import { resolve } from "node:path";
import { BashTool } from "../tools/bash";
import { WorkerWriteScope } from "../tools/worker-write-scope.js";
import type { TaskRequest, VerifyRecipe } from "../types/index";
import { logger } from "../utils/logger.js";
import type { PermissionMode } from "../utils/permission-mode.js";
import { getCurrentShellSettings, type SandboxSettings } from "../utils/settings";
import { prepareVerifySandbox } from "../verify/entrypoint";
import type { SetupShortCircuit, StreamRunnerDeps } from "./stream-runner-types.js";
import { requestWorkerApproval, WORKER_APPROVAL_LIMITS } from "./worker-approval.js";

/** The durable job's owner-approval channel; undefined for a worker without a job. */
export function workerApproveChannel(request: TaskRequest) {
  return request.artifactJobPath
    ? (name: string, input: unknown, toolCallId: string, abortSignal?: AbortSignal, policyRequired?: boolean) =>
        requestWorkerApproval(
          request.artifactJobPath!,
          name,
          input,
          toolCallId,
          abortSignal,
          WORKER_APPROVAL_LIMITS.waitMs,
          policyRequired,
        )
    : undefined;
}

export type WorkerApprove = ReturnType<typeof workerApproveChannel>;

/** The prepared workspace a worker runs in. */
export interface WorkerWorkspace {
  kind: "workspace";
  topBash: BashTool;
  childCwd: string;
  scoped: WorkerWriteScope | undefined;
  verifyPreparedRecipe: VerifyRecipe | null;
  childBash: BashTool;
}

/**
 * Bind the write scope (an unbindable scope short-circuits), prepare the verify sandbox
 * (bootstrap needs a live owner approval outside yolo) and spawn the child shell.
 */
export async function prepareWorkerWorkspace(
  request: TaskRequest,
  deps: Pick<StreamRunnerDeps, "getBash">,
  {
    isVerify,
    permissionMode,
    approve,
    onActivity,
    signal,
  }: {
    isVerify: boolean;
    permissionMode: PermissionMode | undefined;
    approve: WorkerApprove;
    onActivity?: (detail: string) => void;
    signal?: AbortSignal;
  },
): Promise<WorkerWorkspace | SetupShortCircuit> {
  const verifySandboxOverrides: SandboxSettings = isVerify
    ? { allowNet: true, allowedHosts: undefined, allowEphemeralInstall: true, hostBrowserCommandsOnHost: true }
    : {};
  let verifyPreparedSettings: SandboxSettings | null = null;
  let verifyPreparedRecipe: VerifyRecipe | null = null;
  const topBash = deps.getBash();
  const childCwd = request.cwd ? resolve(topBash.getCwd(), request.cwd) : topBash.getCwd();
  let scoped: WorkerWriteScope | undefined;
  if (request.writeScope !== undefined) {
    try {
      scoped = new WorkerWriteScope(childCwd, request.writeScope);
    } catch (err) {
      logger.file("warn", "orchestrator", "Worker file scope setup refused", { error: String(err) });
      return {
        kind: "short-circuit",
        result: {
          success: false,
          output: `worker_write_scope_refused: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }
  if (isVerify && !request.reviewOf) {
    const prepared = await prepareVerifySandbox(
      childCwd,
      { ...topBash.getSandboxSettings(), ...verifySandboxOverrides },
      undefined,
      onActivity,
      topBash.getSandboxMode(),
      permissionMode && permissionMode !== "yolo"
        ? async (operation) => {
            if (!approve)
              throw new Error(
                "permission_required: verification bootstrap needs a live owner approval UI; no bootstrap command executed.",
              );
            await approve("verification_bootstrap", operation, `bootstrap-${crypto.randomUUID()}`, signal);
          }
        : undefined,
    );
    verifyPreparedSettings = prepared.sandboxSettings;
    verifyPreparedRecipe = prepared.profile.recipe;
  }
  const childBash = new BashTool(childCwd, {
    workerScope: true,
    sandboxMode: topBash.getSandboxMode(),
    sandboxSettings: isVerify
      ? (verifyPreparedSettings ?? { ...topBash.getSandboxSettings(), ...verifySandboxOverrides })
      : topBash.getSandboxSettings(),
    shellSettings: getCurrentShellSettings(),
  });
  return { kind: "workspace", topBash, childCwd, scoped, verifyPreparedRecipe, childBash };
}
