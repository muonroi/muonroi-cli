/**
 * One job: serve the UI one live snapshot of background jobs (delegations, worker approvals,
 * backgrounded shells) per in-flight registry read. Moved from orchestrator.ts (Agent split
 * phase 4); bodies verbatim behind private late-bound accessors over the host.
 */

import type { BashTool } from "../tools/bash";
import type { BackgroundJobSnapshot } from "../utils/background-jobs.js";
import { logger } from "../utils/logger.js";
import type { DelegationManager } from "./delegations";

/** What a snapshot reads, at call time. */
export interface BackgroundJobSnapshotHost {
  readonly delegations: DelegationManager;
  readonly bash: BashTool;
}

export class BackgroundJobSnapshotReader {
  constructor(private readonly host: BackgroundJobSnapshotHost) {}

  private get delegations(): DelegationManager {
    return this.host.delegations;
  }

  private get bash(): BashTool {
    return this.host.bash;
  }

  /**
   * Live state of every background job (delegations + backgrounded shells),
   * for the UI's Agents rail and /jobs view. A spawning tool's result only
   * says the job STARTED; this is where its real state lives.
   */
  async getBackgroundJobSnapshot(): Promise<BackgroundJobSnapshot> {
    // The TUI polls this every 2s with no in-flight guard. One call can block for
    // many seconds (each job lock that never frees costs a ~10.5s withFileLock
    // timeout, and withFileLock queues same-path callers in-process), so
    // un-coalesced polls pile up, each retaining its parsed job records. Measured
    // by .tmp-repro: 75 calls in flight and heap +100MB after 180s. Callers share
    // the one pending read; the next tick after it settles starts a fresh one.
    if (!this._backgroundSnapshotInFlight) {
      const pending = this.readBackgroundJobSnapshot().finally(() => {
        if (this._backgroundSnapshotInFlight === pending) this._backgroundSnapshotInFlight = null;
      });
      this._backgroundSnapshotInFlight = pending;
    }
    return this._backgroundSnapshotInFlight;
  }

  private _backgroundSnapshotInFlight: Promise<BackgroundJobSnapshot> | null = null;

  private async readBackgroundJobSnapshot(): Promise<BackgroundJobSnapshot> {
    const delegations: BackgroundJobSnapshot["delegations"] = {};
    try {
      for (const d of await this.delegations.list()) {
        delegations[d.id] = {
          state: d.status === "running" ? "running" : d.status === "complete" ? "done" : "failed",
          ...(d.status === "running" ? {} : { summary: d.summary }),
        };
      }
    } catch (err) {
      logger.warn("orchestrator", "Background delegation snapshot failed", { error: String(err) });
    }
    return {
      delegations,
      workerApprovals: await this.delegations.pollApprovals(),
      processes: this.bash.getBackgroundProcessStates(),
      processesSince: this.bash.createdAt,
    };
  }
}
