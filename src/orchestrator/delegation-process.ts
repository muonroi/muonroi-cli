/**
 * Worker process liveness and termination: whether a job's detached worker is alive, reconciling
 * a running record whose worker died into a failure, and killing a worker (taskkill /T on
 * Windows, SIGTERM elsewhere) before recording the cancellation.
 */
import { execFile } from "child_process";
import type { ToolResult } from "../types/index";
import { logger } from "../utils/logger.js";
import type { DelegationHost } from "./delegation-host.js";
import { readRecord, type StoredDelegation } from "./delegation-store.js";
import { failDelegation } from "./delegation-terminal.js";

export async function kill(host: DelegationHost, id: string): Promise<ToolResult> {
  const jobPath = await host.jobPath(id);
  const stored = await readRecord(jobPath);
  if (stored && !host.canAccess(stored)) {
    return { success: false, output: `Delegation "${id}" belongs to another session.` };
  }
  const record = await host.reconcile(jobPath);
  if (!record) {
    return {
      success: false,
      output: `Delegation "${id}" not found.`,
    };
  }

  if (record.status !== "running") {
    if (stored?.status === "running" && record.status === "error") {
      return { success: true, output: `Delegation "${id}" already exited; recorded its failure.` };
    }
    return {
      success: false,
      output: `Delegation "${id}" is not running (status: ${record.status}).`,
    };
  }

  const pid = record.pid;
  if (!pid) {
    await failDelegation(jobPath, "Cancelled: Process PID was not recorded.", "", { cancelled: true });
    return {
      success: true,
      output: `Delegation "${id}" marked as cancelled (no active process ID was found).`,
    };
  }

  try {
    if (process.platform === "win32") {
      await new Promise<void>((resolve, reject) => {
        execFile("taskkill", ["/F", "/T", "/PID", pid.toString()], { timeout: 3000, windowsHide: true }, (err) =>
          err ? reject(err) : resolve(),
        );
      });
    } else {
      process.kill(pid, "SIGTERM");
    }
    const deadline = Date.now() + 3000;
    while (isProcessAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (isProcessAlive(pid)) throw new Error("Worker remained alive after termination request");
  } catch (err) {
    logger.error("orchestrator", "Delegation termination failed", { id, pid, error: String(err) });
    if (isProcessAlive(pid))
      return { success: false, output: `Failed to terminate delegation "${id}": ${String(err)}` };
  }

  await failDelegation(jobPath, "Cancelled by user.", "", { cancelled: true });

  return {
    success: true,
    output: `Delegation "${id}" (PID: ${pid}) has been terminated.`,
  };
}

export async function reconcile(host: DelegationHost, jobPath: string): Promise<StoredDelegation | null> {
  const initial = await readRecord(jobPath);
  if (!initial || !host.canAccess(initial) || initial.status !== "running") return initial;
  // start() persists the job before spawning; do not race the PID handoff.
  if (!initial.pid && Date.now() - Date.parse(initial.startedAt) < 10_000) return initial;
  if (initial.pid && isProcessAlive(initial.pid)) return initial;
  await failDelegation(jobPath, "Background worker exited before saving a result.");
  return readRecord(jobPath);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    logger.debug("orchestrator", "Delegation PID check", { pid, code, error: String(err) });
    // An access denial is not evidence of death.
    return code !== "ESRCH";
  }
}
