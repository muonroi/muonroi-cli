/**
 * Owner worker-approval endpoints: pushing a permission-mode change to this owner's running
 * workers, polling (and lease-renewing) the approval requests addressed to the live controller,
 * and recording the owner's decision on one request.
 */
import { withFileLock } from "../utils/file-lock.js";
import { logger } from "../utils/logger.js";
import type { DelegationHost } from "./delegation-host.js";
import { loadDelegation, writeRecord } from "./delegation-store.js";
import {
  applyWorkerPermissionMode,
  decideWorkerApproval,
  pendingWorkerApprovals,
  WORKER_APPROVAL_LIMITS,
  type WorkerApprovalView,
} from "./worker-approval.js";

export async function setPermissionMode(
  host: DelegationHost,
  mode: import("../utils/permission-mode.js").PermissionMode,
): Promise<number> {
  let updated = 0;
  for (const jobPath of await host.jobPaths())
    await withFileLock(jobPath, async () => {
      const record = await loadDelegation(jobPath);
      if (
        !host.getOwnerId() ||
        record.parentSessionId !== host.getOwnerId() ||
        record.status !== "running" ||
        record.kind === "council"
      )
        return;
      applyWorkerPermissionMode(record, mode);
      await writeRecord(jobPath, record);
      updated++;
    });
  return updated;
}

export async function pollApprovals(host: DelegationHost): Promise<WorkerApprovalView[]> {
  const digest = host.approvalDigest();
  if (!digest || !host.getOwnerId()) return [];
  const pending: WorkerApprovalView[] = [];
  for (const jobPath of await host.jobPaths()) {
    try {
      // Local job paths span sessions. Skip foreign locks, then recheck
      // ownership under the lock before renewing any lease.
      const initial = await loadDelegation(jobPath);
      if (initial.parentSessionId !== host.getOwnerId()) continue;
      await withFileLock(jobPath, async () => {
        const record = await loadDelegation(jobPath);
        if (
          host.approvalDigest() !== digest ||
          record.parentSessionId !== host.getOwnerId() ||
          record.status !== "running" ||
          record.approvalController?.digest !== digest ||
          !(Date.parse(record.approvalController.expiresAt) > Date.now())
        )
          return;
        record.approvalController.expiresAt = new Date(Date.now() + WORKER_APPROVAL_LIMITS.leaseMs).toISOString();
        await writeRecord(jobPath, record);
        pending.push(...pendingWorkerApprovals(record));
      });
    } catch (err) {
      // One wedged job (e.g. a lock whose holder died) must not hide the
      // approvals of every other job, nor reject the whole snapshot poll.
      logger.warn("orchestrator", "Worker approval poll skipped a job", { jobPath, error: String(err) });
    }
  }
  return pending;
}

export async function decideApproval(host: DelegationHost, view: WorkerApprovalView, approved: boolean): Promise<void> {
  if (!host.approvalDigest() || !host.getOwnerId()) throw new Error("Worker approval requires the live owning TUI.");
  await decideWorkerApproval(
    await host.jobPath(view.jobId),
    host.getOwnerId()!,
    host.approvalDigest()!,
    view,
    approved,
  );
}
