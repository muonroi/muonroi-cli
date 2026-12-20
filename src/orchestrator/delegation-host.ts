/**
 * The DelegationManager surface that delegation code moved out of the class calls back through.
 * The manager builds ONE host of late-bound arrow closures (`jobPaths: () => this.jobPaths()`), so
 * prototype and instance spies on the manager keep intercepting every internal call, and
 * `approvalDigest()` / `getOwnerId()` are live reads at each call. Two moved call sites keep the
 * original behaviour of reading the owner once and using it after an await (ownedJobTitle in
 * delegation-queries.ts and startPlanRevalidation in delegation-plan-revalidation-dispatch.ts).
 */
import type { DelegationRun, TaskRequest, ToolResult } from "../types/index";
import type { PlanReviewBinding, PlanReviewDispatch } from "../workflow/async-plan-review.js";
import type { StartDelegationOptions, StoredDelegation } from "./delegation-store.js";
import type { WriterLike } from "./worker-dispatch-guard.js";

export interface DelegationHost {
  getOwnerId(): string | undefined;
  jobPaths(): Promise<string[]>;
  jobPath(id: string): Promise<string>;
  getById(id: string): Promise<StoredDelegation | null>;
  canAccess(record: StoredDelegation): boolean;
  acknowledge(id: string, version: string): Promise<ToolResult>;
  isUnackedDelivery(record: StoredDelegation): boolean;
  hydrateStaleCandidates(): Promise<Set<string>>;
  ackStaleDeliveries(turnStartedAt: string): Promise<string[]>;
  reconcile(jobPath: string): Promise<StoredDelegation | null>;
  getCwd(): string;
  getStorageCwd(): string;
  /** Live read of the manager's approval-controller digest (set by a mounted TUI). */
  approvalDigest(): string | undefined;
  runningWriters(): Promise<WriterLike[]>;
  startPlanRevalidation(
    cwd: string,
    request: PlanReviewDispatch,
    options: StartDelegationOptions,
    signal?: AbortSignal,
  ): Promise<ToolResult>;
  spawnWorker(
    request: TaskRequest,
    options: StartDelegationOptions,
    kind?: "task" | "council",
    council?: StoredDelegation["council"],
    planReview?: PlanReviewBinding,
    planRevalidation?: StoredDelegation["planRevalidation"],
  ): Promise<ToolResult>;
  jobPathForRecord(record: StoredDelegation): string;
  rejectedWorkerModels(): Promise<Map<string, string>>;
  list(): Promise<DelegationRun[]>;
  revalidationHasNoVerdict(job: StoredDelegation): boolean;
  readResult(
    id: string,
    deliverToOwner?: boolean,
    page?: { offset?: number; maxChars?: number },
    deliveryVia?: "notice" | "read",
  ): Promise<ToolResult>;
  kill(id: string): Promise<ToolResult>;
  acceptanceIsCurrent(record: StoredDelegation): Promise<boolean>;
  trackDelivered(id: string): void;
  noteFullDelivery(id: string, resultVersion: string, via: "notice" | "read"): void;
}
