import { createHash, randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { WorkerWriteScope } from "../tools/worker-write-scope.js";
import type { DelegationRun, TaskRequest, ToolResult } from "../types/index";
import type { DelegationAcceptanceInput } from "../types/index.js";
import { withFileLock } from "../utils/file-lock.js";
import { logger } from "../utils/logger.js";
import type {
  CompletedPlanReview,
  PlanReviewBinding,
  PlanReviewDispatch,
  PlanReviewRead,
} from "../workflow/async-plan-review.js";
import * as Acceptance from "./delegation-acceptance.js";
import { readMutationCaptures, WRITTEN_PATHS_PER_JOB } from "./delegation-artifacts.js";
import * as Delivery from "./delegation-delivery.js";
import * as Dispatch from "./delegation-dispatch.js";
import type { DelegationHost } from "./delegation-host.js";
import { appendMessage, MESSAGE_LIMITS, pendingQuestion } from "./delegation-mailbox.js";
import * as OwnerReads from "./delegation-owner-reads.js";
import * as PlanRevalidation from "./delegation-plan-revalidation-dispatch.js";
import * as PlanReview from "./delegation-plan-review.js";
import * as WorkerProcess from "./delegation-process.js";
import {
  type DelegationLedgerEntry,
  type DelegationNotification,
  ensureDelegationsDir,
  loadDelegation,
  readDelegationFiles,
  readRecord,
  type StartDelegationOptions,
  type StoredDelegation,
  writeRecord,
} from "./delegation-store.js";
import {
  excerpt,
  toDelegationRun,
  VERIFY_EVIDENCE_EXCERPT,
  VERIFY_EVIDENCE_JOBS,
  workerAnswer,
} from "./delegation-views.js";
import {
  applyWorkerPermissionMode,
  decideWorkerApproval,
  pendingWorkerApprovals,
  WORKER_APPROVAL_LIMITS,
  type WorkerApprovalView,
} from "./worker-approval.js";
import type { WriterLike } from "./worker-dispatch-guard.js";
import { attemptedWritePaths } from "./worker-failure-recovery.js";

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

  async setPermissionMode(mode: import("../utils/permission-mode.js").PermissionMode): Promise<number> {
    let updated = 0;
    for (const jobPath of await this.jobPaths())
      await withFileLock(jobPath, async () => {
        const record = await loadDelegation(jobPath);
        if (
          !this.getOwnerId() ||
          record.parentSessionId !== this.getOwnerId() ||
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
  private approvalControllerDigest: string | undefined;
  /** Called only by a mounted live TUI. Headless agents never advertise approval. */
  setApprovalController(active: boolean): void {
    this.approvalControllerDigest = active
      ? (this.approvalControllerDigest ?? createHash("sha256").update(randomUUID()).digest("hex"))
      : undefined;
  }

  async pollApprovals(): Promise<WorkerApprovalView[]> {
    const digest = this.approvalControllerDigest;
    if (!digest || !this.getOwnerId()) return [];
    const pending: WorkerApprovalView[] = [];
    for (const jobPath of await this.jobPaths()) {
      try {
        await withFileLock(jobPath, async () => {
          const record = await loadDelegation(jobPath);
          if (
            this.approvalControllerDigest !== digest ||
            record.parentSessionId !== this.getOwnerId() ||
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

  async decideApproval(view: WorkerApprovalView, approved: boolean): Promise<void> {
    if (!this.approvalControllerDigest || !this.getOwnerId())
      throw new Error("Worker approval requires the live owning TUI.");
    await decideWorkerApproval(
      await this.jobPath(view.jobId),
      this.getOwnerId()!,
      this.approvalControllerDigest,
      view,
      approved,
    );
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

  async ownedJobTitle(id: string): Promise<string | undefined> {
    const owner = this.getOwnerId();
    if (!owner) return undefined;
    const record = await this.getById(id);
    return record?.parentSessionId === owner ? record.description?.trim() || record.title?.trim() : undefined;
  }

  async list(): Promise<DelegationRun[]> {
    const items = await Promise.all((await this.jobPaths()).map((jobPath) => this.reconcile(jobPath)));

    return items
      .filter((item): item is StoredDelegation => item !== null)
      .filter((item) => this.canAccess(item))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map(toDelegationRun);
  }

  /**
   * Read-only snapshot for the host-carried post-compaction delegation ledger
   * (delegation-ledger.ts). Same visibility and reconcile semantics as `list()`;
   * never marks delivery, ACK or notification.
   */
  /**
   * Host-recorded evidence of this session's finished workers, for the FLOW verify
   * council, so a proof a worker already produced reaches the council even when
   * main's own flow_verify evidence leaves it out. Measured (session 36185ebf61a8):
   * the council raised F4 "byte-compare BOTH protected homes" in verify rounds 1,
   * 3 and 4 although worker steady-teal-otter had run exactly that proof at 04:40;
   * main's evidence (2.4-3.9k chars, capped at 4k) did not mention it in rounds 3
   * and 4. Read-only: never marks delivery, ACK or notification.
   */
  async verifyWorkerEvidence(limit = VERIFY_EVIDENCE_JOBS): Promise<string> {
    const items = await Promise.all((await this.jobPaths()).map((jobPath) => this.reconcile(jobPath)));
    const done = items
      .filter((item): item is StoredDelegation => item !== null)
      .filter((item) => this.canAccess(item))
      .filter((item) => item.kind !== "council" && !item.planReview && !item.planRevalidation)
      .filter((item) => item.status !== "running" && Boolean(item.completedAt))
      .sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""))
      .slice(0, limit);
    const blocks: string[] = [];
    for (const record of done) {
      let answer: string;
      try {
        answer = workerAnswer(await fs.readFile(record.outputPath, "utf8"));
      } catch (err) {
        logger.warn("orchestrator", "verify evidence: worker result unreadable", { id: record.id, error: String(err) });
        answer = "(result unreadable)";
      }
      const tools = new Map<string, number>();
      for (const a of record.toolArtifacts ?? []) tools.set(a.toolName, (tools.get(a.toolName) ?? 0) + 1);
      const runs = (record.hostReview?.toolEvidence ?? [])
        .filter((e) => e.tool === "verification_run")
        .map((e) => (e.exitCode === undefined ? "not executed" : `exit=${e.exitCode}`));
      blocks.push(
        [
          `- ${record.id} [${record.agent}, ${record.status}, completed ${record.completedAt}] ${record.description}`,
          ...(tools.size ? [`  tools: ${[...tools].map(([t, n]) => `${t}x${n}`).join(", ")}`] : []),
          ...(runs.length ? [`  verification_run: ${runs.join(", ")}`] : []),
          `  answer: ${excerpt(answer, VERIFY_EVIDENCE_EXCERPT).replace(/\n/g, "\n    ")}`,
        ].join("\n"),
      );
    }
    return blocks.join("\n");
  }

  /**
   * Targets of the captured edit/write calls of this session's workers that started at or after
   * `sinceIso` (all of them when omitted): the files the run ATTEMPTED to write, newest last. The
   * deliverable gate checks which of them exist and whether git tracks them (deliverable-gate.ts).
   */
  async writtenPaths(sinceIso?: string | null): Promise<string[]> {
    const perJob: Array<{ startedAt: string; paths: string[] }> = [];
    for (const jobPath of await this.jobPaths()) {
      const record = await this.reconcile(jobPath);
      if (!record || !this.canAccess(record) || record.kind === "council" || record.planReview) continue;
      if (sinceIso && record.startedAt < sinceIso) continue;
      const paths = attemptedWritePaths(await readMutationCaptures(jobPath, record), WRITTEN_PATHS_PER_JOB) ?? [];
      perJob.push({ startedAt: record.startedAt, paths });
    }
    return perJob.sort((a, b) => a.startedAt.localeCompare(b.startedAt)).flatMap((job) => job.paths);
  }

  async ledgerSnapshot(): Promise<DelegationLedgerEntry[]> {
    const items = await Promise.all((await this.jobPaths()).map((jobPath) => this.reconcile(jobPath)));
    return items
      .filter((item): item is StoredDelegation => item !== null)
      .filter((item) => this.canAccess(item))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .map((record) => {
        const question = pendingQuestion(record);
        return {
          id: record.id,
          agent: record.agent,
          description: record.description,
          status: record.status,
          startedAt: record.startedAt,
          ...(record.completedAt ? { completedAt: record.completedAt } : {}),
          ...(record.writeScope !== undefined ? { writeScope: [...record.writeScope] } : {}),
          ...(record.resultVersion ? { resultVersion: record.resultVersion } : {}),
          acknowledged: !!record.resultVersion && record.acknowledgedVersion === record.resultVersion,
          ...(question ? { pendingQuestionId: question.id } : {}),
        };
      });
  }

  /** Main-only bound endpoint. Queues quickly; caller chooses whether to host-wait afterwards. */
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

  async sendMessage(
    id: string,
    message: string,
    replyTo: string | undefined,
    toolCallId: string,
    writeScope?: string[],
  ): Promise<ToolResult> {
    try {
      // Providers may emit an empty optional string for a proactive instruction.
      // Nonempty opaque correlation IDs remain unchanged and must still match.
      if (typeof replyTo === "string" && !replyTo.trim()) replyTo = undefined;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id) || !this.getOwnerId())
        throw new Error("message requires a valid owned job ID and main session.");
      const record = await this.getById(id);
      if (!record || record.parentSessionId !== this.getOwnerId())
        throw new Error("message job is not owned by this main session.");
      const jobPath = await this.jobPath(id);
      return await withFileLock(jobPath, async () => {
        const current = await loadDelegation(jobPath);
        if (current.parentSessionId !== this.getOwnerId()) throw new Error("message job ownership changed.");
        if (current.messagingProtocol !== 1)
          throw new Error("message receiver unsupported: legacy worker has no messaging protocol; start a new worker.");
        const previous = current.mailbox?.messages.find((m) => m.sender === "main" && m.toolCallId === toolCallId);
        if (previous && JSON.stringify(previous.writeScope) !== JSON.stringify(writeScope))
          throw new Error("message scope idempotency conflict.");
        let updatedScope: WorkerWriteScope | undefined;
        if (writeScope !== undefined && !previous) {
          if (
            current.writeScope === undefined ||
            !current.writeScopeBinding ||
            !Number.isSafeInteger(current.writeScopeVersion)
          )
            throw new Error("Cannot retrofit file isolation onto an unscoped live worker; start a file-scoped worker.");
          updatedScope = new WorkerWriteScope(current.cwd, writeScope);
          if (updatedScope.binding.root !== current.writeScopeBinding.root)
            throw new Error("Scope decisions cannot change the execution workspace.");
        }
        const sent = appendMessage(
          current,
          "main",
          replyTo === undefined ? "instruction" : "reply",
          message,
          toolCallId,
          replyTo,
        );
        if (updatedScope) {
          const scopeBytes = Buffer.byteLength(JSON.stringify(writeScope), "utf8");
          if (current.mailbox!.totalBytes + scopeBytes > MESSAGE_LIMITS.totalBytes)
            throw new Error("message mailbox capacity exceeded by scope decision.");
          current.mailbox!.totalBytes += scopeBytes;
          current.writeScope = [...writeScope!];
          current.writeScopeVersion! += 1;
          current.writeScopeBinding = updatedScope.binding;
          sent.writeScope = [...writeScope!];
          sent.writeScopeVersion = current.writeScopeVersion;
        }
        await writeRecord(jobPath, current);
        return {
          success: true,
          output: `jobId=${id} status=${current.status} messageId=${sent.id} sequence=${sent.sequence} kind=${sent.kind} queued=true${replyTo ? ` replyTo=${replyTo}` : ""}${sent.writeScopeVersion ? ` writeScopeVersion=${sent.writeScopeVersion} writeScope=${JSON.stringify(sent.writeScope)} effective=before-next-write` : ""}`,
        };
      });
    } catch (err) {
      logger.file("warn", "orchestrator", "Owner message refused", { id, error: String(err) });
      return { success: false, output: `message_refused: ${err instanceof Error ? err.message : String(err)}` };
    }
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
