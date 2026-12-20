/**
 * Background delegations — the public surface and the per-owner job registry. Re-exports every
 * name the delegation-*.ts modules provide and keeps DelegationManager: which job files this
 * owner may see (jobPaths / jobPath / getById / canAccess / runningWriters), the approval
 * controller digest, the late-bound host the moved code calls back through, and one-line
 * delegates for every public method. Module map: docs/superpowers/plans/2026-12-20-delegations-split.md.
 */
import { createHash, randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import type { DelegationRun, TaskRequest, ToolResult } from "../types/index";
import type { DelegationAcceptanceInput } from "../types/index.js";
import { logger } from "../utils/logger.js";
import type {
  CompletedPlanReview,
  PlanReviewBinding,
  PlanReviewDispatch,
  PlanReviewRead,
} from "../workflow/async-plan-review.js";
import * as Acceptance from "./delegation-acceptance.js";
import * as Delivery from "./delegation-delivery.js";
import * as Dispatch from "./delegation-dispatch.js";
import type { DelegationHost } from "./delegation-host.js";
import * as OwnerApprovals from "./delegation-owner-approvals.js";
import * as OwnerMessaging from "./delegation-owner-messaging.js";
import * as OwnerReads from "./delegation-owner-reads.js";
import * as PlanRevalidation from "./delegation-plan-revalidation-dispatch.js";
import * as PlanReview from "./delegation-plan-review.js";
import * as WorkerProcess from "./delegation-process.js";
import * as Queries from "./delegation-queries.js";
import {
  type DelegationLedgerEntry,
  type DelegationNotification,
  ensureDelegationsDir,
  readDelegationFiles,
  readRecord,
  type StartDelegationOptions,
  type StoredDelegation,
} from "./delegation-store.js";
import type { WorkerApprovalView } from "./worker-approval.js";
import type { WriterLike } from "./worker-dispatch-guard.js";

export { readReviewArtifact, saveDelegationToolResult } from "./delegation-artifacts.js";
export { STALE_DELIVERY_TURNS } from "./delegation-delivery.js";
export { resolveMockLlmDir } from "./delegation-dispatch.js";
export {
  type DelegationLedgerEntry,
  type DelegationNotification,
  loadDelegation,
  type StoredDelegation,
  writeDelegationRecord,
} from "./delegation-store.js";
export {
  completeDelegation,
  delegationFailureKind,
  failDelegation,
  noteDelegationProgress,
  rateLimitedDelegationError,
  saveDelegationCouncilTrace,
} from "./delegation-terminal.js";
export {
  DEFAULT_INLINE_RESULT_CHARS,
  INLINE_RESULT_BEGIN,
  INLINE_RESULT_END,
  inlineResultChars,
  pageResultText,
  resultModelView,
  withoutInlineResults,
} from "./delegation-views.js";

/**
 * The runCouncil options a detached council takes from its stored brief
 * (src/index.ts). Only a brief that carries a language policy or an explicit
 * language gets a fixed output language (R35, fix round 2 N1).
 */
export function councilBriefRunOptions(brief: NonNullable<StoredDelegation["council"]>): {
  synthesisOutputContract: string;
  outputLanguage?: string;
  languagePolicy?: "fixed";
  planAuthorModelId?: string;
} {
  return {
    synthesisOutputContract: brief.outputContract,
    ...(brief.outputLanguage ? { outputLanguage: brief.outputLanguage } : {}),
    ...(brief.languagePolicy ? { languagePolicy: brief.languagePolicy } : {}),
    ...(brief.planAuthorModelId ? { planAuthorModelId: brief.planAuthorModelId } : {}),
  };
}

export class DelegationManager {
  private readonly delivery: Delivery.DeliveryState = Delivery.createDeliveryState();
  private readonly host: DelegationHost = {
    getOwnerId: () => this.getOwnerId(),
    jobPaths: () => this.jobPaths(),
    jobPath: (id) => this.jobPath(id),
    getById: (id) => this.getById(id),
    canAccess: (record) => this.canAccess(record),
    acknowledge: (id, version) => this.acknowledge(id, version),
    isUnackedDelivery: (record) => this.isUnackedDelivery(record),
    hydrateStaleCandidates: () => this.hydrateStaleCandidates(),
    ackStaleDeliveries: (turnStartedAt) => this.ackStaleDeliveries(turnStartedAt),
    reconcile: (jobPath) => this.reconcile(jobPath),
    getCwd: () => this.getCwd(),
    getStorageCwd: () => this.getStorageCwd(),
    approvalDigest: () => this.approvalControllerDigest,
    runningWriters: () => this.runningWriters(),
    startPlanRevalidation: (cwd, request, options, signal) => this.startPlanRevalidation(cwd, request, options, signal),
    spawnWorker: (request, options, kind, council, planReview, planRevalidation) =>
      this.spawnWorker(request, options, kind, council, planReview, planRevalidation),
    jobPathForRecord: (record) => this.jobPathForRecord(record),
    rejectedWorkerModels: () => this.rejectedWorkerModels(),
    list: () => this.list(),
    revalidationHasNoVerdict: (job) => this.revalidationHasNoVerdict(job),
    readResult: (id, deliverToOwner, page, deliveryVia) => this.readResult(id, deliverToOwner, page, deliveryVia),
    kill: (id) => this.kill(id),
    acceptanceIsCurrent: (record) => this.acceptanceIsCurrent(record),
    trackDelivered: (id) => this.trackDelivered(id),
    noteFullDelivery: (id, resultVersion, via) => this.noteFullDelivery(id, resultVersion, via),
  };

  /** Watermark: notices consumed at or before this sequence were in a turn's starting prompt. */
  currentDeliverySeq(): number {
    return Delivery.currentDeliverySeq(this.delivery);
  }

  private noteFullDelivery(id: string, resultVersion: string, via: Delivery.FullDelivery["via"]): void {
    Delivery.noteFullDelivery(this.delivery, id, resultVersion, via);
  }

  private trackDelivered(id: string): void {
    Delivery.trackDelivered(this.delivery, id);
  }

  private isUnackedDelivery(record: StoredDelegation): boolean {
    return Delivery.isUnackedDelivery(this.host, record);
  }

  private hydrateStaleCandidates(): Promise<Set<string>> {
    return Delivery.hydrateStaleCandidates(this.host, this.delivery);
  }

  private ackStaleDeliveries(turnStartedAt: string): Promise<string[]> {
    return Delivery.ackStaleDeliveries(this.host, this.delivery, turnStartedAt);
  }

  /** ACK every full delivery a completed model turn processed (delegation-delivery.ts). Never throws. */
  acknowledgeProcessed(
    visibleNoticeSeq: number,
    readResultTexts: readonly string[],
    turnStartedAt?: string,
  ): Promise<string[]> {
    return Delivery.acknowledgeProcessed(this.host, this.delivery, visibleNoticeSeq, readResultTexts, turnStartedAt);
  }

  acknowledge(id: string, version: string): Promise<ToolResult> {
    return Delivery.acknowledge(this.host, id, version);
  }

  setPermissionMode(mode: import("../utils/permission-mode.js").PermissionMode): Promise<number> {
    return OwnerApprovals.setPermissionMode(this.host, mode);
  }

  private approvalControllerDigest: string | undefined;
  /** Called only by a mounted live TUI. Headless agents never advertise approval. */
  setApprovalController(active: boolean): void {
    this.approvalControllerDigest = active
      ? (this.approvalControllerDigest ?? createHash("sha256").update(randomUUID()).digest("hex"))
      : undefined;
  }

  pollApprovals(): Promise<WorkerApprovalView[]> {
    return OwnerApprovals.pollApprovals(this.host);
  }

  decideApproval(view: WorkerApprovalView, approved: boolean): Promise<void> {
    return OwnerApprovals.decideApproval(this.host, view, approved);
  }

  constructor(
    private readonly getCwd: () => string,
    private readonly getOwnerId: () => string | undefined = () => undefined,
    private readonly getStorageCwd: () => string = getCwd,
  ) {}

  async start(request: TaskRequest, options: StartDelegationOptions): Promise<ToolResult> {
    if (request.agent !== "explore") {
      return {
        success: false,
        output:
          "Background delegations are read-only. Use `delegate` with the `explore` agent, or use `task` for foreground work that may edit files.",
      };
    }

    return this.spawnWorker(request, options);
  }

  async startTask(request: TaskRequest, options: StartDelegationOptions): Promise<ToolResult> {
    return this.spawnWorker(request, options, "task");
  }

  async startCouncil(
    council: NonNullable<StoredDelegation["council"]>,
    options: StartDelegationOptions,
  ): Promise<ToolResult> {
    if (!council.topic.trim() || !council.reason.trim() || !council.outputContract.trim())
      return { success: false, output: "Council requires explicit topic, reason, context and outputContract." };
    return this.spawnWorker(
      { agent: "council", description: council.topic.slice(0, 150), prompt: council.context, modelId: options.model },
      options,
      "council",
      council,
    );
  }

  startPlanReview(
    request: PlanReviewDispatch,
    options: StartDelegationOptions,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    return PlanReview.startPlanReview(this.host, request, options, signal);
  }

  readPlanReview(input: PlanReviewRead): Promise<CompletedPlanReview> {
    return PlanReview.readPlanReview(this.host, input);
  }

  private startPlanRevalidation(
    cwd: string,
    request: PlanReviewDispatch,
    options: StartDelegationOptions,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    return PlanRevalidation.startPlanRevalidation(this.host, cwd, request, options, signal);
  }

  private rejectedWorkerModels(): Promise<Map<string, string>> {
    return PlanRevalidation.rejectedWorkerModels(this.host);
  }

  private revalidationHasNoVerdict(job: StoredDelegation): boolean {
    return PlanRevalidation.revalidationHasNoVerdict(this.host, job);
  }

  private jobPathForRecord(record: StoredDelegation): string {
    return PlanReview.jobPathForRecord(record);
  }

  private spawnWorker(
    request: TaskRequest,
    options: StartDelegationOptions,
    kind?: "task" | "council",
    council?: StoredDelegation["council"],
    planReview?: PlanReviewBinding,
    planRevalidation?: StoredDelegation["planRevalidation"],
  ): Promise<ToolResult> {
    return Dispatch.spawnWorker(this.host, request, options, kind, council, planReview, planRevalidation);
  }

  /** Main-only bound endpoint. Queues quickly; caller chooses whether to host-wait afterwards. */
  ownedJobTitle(id: string): Promise<string | undefined> {
    return Queries.ownedJobTitle(this.host, id);
  }

  list(): Promise<DelegationRun[]> {
    return Queries.list(this.host);
  }

  /** Host-recorded evidence of this session's finished workers, for the FLOW verify council (read-only). */
  verifyWorkerEvidence(limit?: number): Promise<string> {
    return Queries.verifyWorkerEvidence(this.host, limit);
  }

  /** Targets of the captured edit/write calls of this session's workers since `sinceIso` (all when omitted). */
  writtenPaths(sinceIso?: string | null): Promise<string[]> {
    return Queries.writtenPaths(this.host, sinceIso);
  }

  /** Read-only snapshot for the post-compaction delegation ledger (delegation-ledger.ts). */
  ledgerSnapshot(): Promise<DelegationLedgerEntry[]> {
    return Queries.ledgerSnapshot(this.host);
  }

  /**
   * `via: "notice"` marks a delivery that reached main's context outside a tool
   * result (a helper receipt system message): it counts as processed after the
   * next model turn that starts with it, like an inline completion notice.
   */
  read(id: string, deliverToOwner = true, via: Delivery.FullDelivery["via"] = "read"): Promise<string> {
    return OwnerReads.read(this.host, id, deliverToOwner, via);
  }

  /** Host I/O wait for headless foreground tools; never asks the model to poll. */
  waitResult(id: string, signal?: AbortSignal): Promise<ToolResult> {
    return OwnerReads.waitResult(this.host, id, signal);
  }

  /** Main-only bound endpoint. Queues quickly; caller chooses whether to host-wait afterwards. */
  sendMessage(
    id: string,
    message: string,
    replyTo: string | undefined,
    toolCallId: string,
    writeScope?: string[],
  ): Promise<ToolResult> {
    return OwnerMessaging.sendMessage(this.host, id, message, replyTo, toolCallId, writeScope);
  }

  readResult(
    id: string,
    deliverToOwner = true,
    page?: { offset?: number; maxChars?: number },
    deliveryVia: Delivery.FullDelivery["via"] = "read",
  ): Promise<ToolResult> {
    return OwnerReads.readResult(this.host, id, deliverToOwner, page, deliveryVia);
  }

  readToolArtifact(
    id: string,
    toolCallId: string,
    version?: string,
    offset = 0,
    maxChars = 16000,
  ): Promise<ToolResult> {
    return OwnerReads.readToolArtifact(this.host, id, toolCallId, version, offset, maxChars);
  }

  accept(input: DelegationAcceptanceInput): Promise<ToolResult> {
    return Acceptance.accept(this.host, input);
  }

  kill(id: string): Promise<ToolResult> {
    return WorkerProcess.kill(this.host, id);
  }

  consumeNotifications(
    persistDelivery?: (notice: DelegationNotification) => void | Promise<void>,
  ): Promise<DelegationNotification[]> {
    return OwnerReads.consumeNotifications(this.host, persistDelivery);
  }

  private async getById(id: string): Promise<StoredDelegation | null> {
    const record = await this.reconcile(await this.jobPath(id));
    return record && this.canAccess(record) ? record : null;
  }

  /** Older runs stored this owner's jobs under whichever cwd was active then. */
  private async jobPaths(): Promise<string[]> {
    const dir = await ensureDelegationsDir(this.getStorageCwd());
    const local = (await readDelegationFiles(dir)).map((file) => path.join(dir, file));
    const owner = this.getOwnerId();
    if (!owner) return local;
    let projects: import("fs").Dirent[];
    try {
      projects = await fs.readdir(path.dirname(dir), { withFileTypes: true });
    } catch (err) {
      logger.warn("orchestrator", "Failed to discover owner delegation scopes", { dir, error: String(err) });
      return local;
    }
    const migrated = await Promise.all(
      projects
        .filter((entry) => entry.isDirectory() && entry.name !== path.basename(dir))
        .map(async (entry) => {
          const other = path.join(path.dirname(dir), entry.name);
          const paths = (await readDelegationFiles(other)).map((file) => path.join(other, file));
          return (
            await Promise.all(
              paths.map(async (jobPath) => ((await readRecord(jobPath))?.parentSessionId === owner ? jobPath : null)),
            )
          ).filter((jobPath): jobPath is string => jobPath !== null);
        }),
    );
    return [...local, ...migrated.flat()];
  }

  private async jobPath(id: string): Promise<string> {
    const local = path.join(await ensureDelegationsDir(this.getStorageCwd()), `${id}.json`);
    const stored = await readRecord(local);
    if (stored && this.canAccess(stored)) return local;
    const matches = (await this.jobPaths()).filter(
      (candidate) => candidate !== local && path.basename(candidate) === `${id}.json`,
    );
    if (matches.length > 1) throw new Error(`Delegation ID "${id}" is ambiguous across this session's saved scopes.`);
    return matches[0] ?? local;
  }

  /** Owned RUNNING jobs (dead PIDs reconciled to error) as overlap-guard writers. */
  private async runningWriters(): Promise<WriterLike[]> {
    const jobs = await Promise.all((await this.jobPaths()).map((jobPath) => this.reconcile(jobPath)));
    return jobs
      .filter((job): job is StoredDelegation => !!job && job.status === "running" && this.canAccess(job))
      .map((job) => ({
        id: job.id,
        agent: job.agent,
        cwd: job.cwd,
        kind: job.kind,
        reviewOf: job.reviewOf,
        planReview: job.planReview,
        planRevalidation: job.planRevalidation,
        ...(job.writeScope !== undefined
          ? { writeScope: job.writeScope, writeScopeTargets: job.writeScopeBinding?.targets }
          : {}),
      }));
  }

  private acceptanceIsCurrent(record: StoredDelegation): Promise<boolean> {
    return Acceptance.acceptanceIsCurrent(this.host, record);
  }

  private reconcile(jobPath: string): Promise<StoredDelegation | null> {
    return WorkerProcess.reconcile(this.host, jobPath);
  }

  private canAccess(record: StoredDelegation): boolean {
    return !record.parentSessionId || record.parentSessionId === this.getOwnerId();
  }
}
