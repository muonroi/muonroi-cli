/**
 * The DelegationManager surface that delegation code moved out of the class calls back through.
 * The manager builds ONE host of late-bound arrow closures (`jobPaths: () => this.jobPaths()`), so
 * prototype and instance spies on the manager keep intercepting every internal call, and
 * `approvalDigest()` / `getOwnerId()` are live reads (never cache them across an await).
 */
import type { StoredDelegation } from "./delegation-store.js";
import type { WriterLike } from "./worker-dispatch-guard.js";

export interface DelegationHost {
  getOwnerId(): string | undefined;
  jobPaths(): Promise<string[]>;
  jobPath(id: string): Promise<string>;
  getById(id: string): Promise<StoredDelegation | null>;
  canAccess(record: StoredDelegation): boolean;
  acknowledge(id: string, version: string): Promise<import("../types/index").ToolResult>;
  isUnackedDelivery(record: StoredDelegation): boolean;
  hydrateStaleCandidates(): Promise<Set<string>>;
  ackStaleDeliveries(turnStartedAt: string): Promise<string[]>;
  reconcile(jobPath: string): Promise<StoredDelegation | null>;
  getCwd(): string;
  getStorageCwd(): string;
  /** Live read of the manager's approval-controller digest (set by a mounted TUI). */
  approvalDigest(): string | undefined;
  runningWriters(): Promise<WriterLike[]>;
}
