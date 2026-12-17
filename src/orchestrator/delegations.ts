import { readFileSync } from "node:fs";
import { execFile, spawn } from "child_process";
import { createHash, randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { formatCouncilCostLine } from "../council/cost.js";
import { degradingSteps, formatDegradedLine } from "../council/degraded.js";
import { getBlockedModel, isModelBlocked } from "../council/model-blocklist.js";
import { getModelInfo } from "../models/registry.js";
import { currentAuthMode, recordModelRejection } from "../providers/model-rejections.js";
import {
  isRateLimitError,
  isRateLimitFailureText,
  isRateLimitRetryExhausted,
} from "../providers/rate-limit-backoff.js";
import type { ProviderId } from "../providers/types.js";
import { retryBackoffMs } from "../storage/atomic-io.js";
import { STALE_FILE_WRITE_PREFIX } from "../tools/file-tracker.js";
import { resolveGateCatalog } from "../tools/run-gate.js";
import { WorkerWriteScope, type WorkerWriteScopeBinding } from "../tools/worker-write-scope.js";
import type { DelegationFailureKind, DelegationRun, DelegationStatus, TaskRequest, ToolResult } from "../types/index";
import type { DelegationAcceptanceInput, ReviewToolEvidence, ReviewVerdict } from "../types/index.js";
import { BACKGROUND_WAIT_GUIDANCE, formatDelegationStarted } from "../utils/background-jobs.js";
import { withFileLock } from "../utils/file-lock.js";
import { isLinkFreeBelow } from "../utils/link-free-path.js";
import { workerLogEnvironment } from "../utils/log-context.js";
import { logger, redactSecrets } from "../utils/logger.js";
import { muonroiHome } from "../utils/muonroi-home.js";
import type { SandboxMode, SandboxSettings } from "../utils/settings";
import {
  assertPlanReviewCurrent,
  type CompletedPlanReview,
  type PlanReviewBinding,
  type PlanReviewDispatch,
  type PlanReviewRead,
  planReviewBinding,
} from "../workflow/async-plan-review.js";
import { buildCouncilContextBundle } from "../workflow/council-context.js";
import { buildDebateTopic } from "../workflow/plan-council-prompts.js";
import { verdictFindings } from "../workflow/review-findings.js";
import {
  extractStructuredVerdict,
  inspectStructuredVerdict,
  VERDICT_OUTPUT_CONTRACT,
} from "../workflow/verdict-schema.js";
import { advancePhase, setStateField } from "../workflow/workflow-engine.js";
import {
  type CouncilReportReference,
  councilReportDirectory,
  readCouncilReport,
  validateCouncilTrace,
  writeCouncilReport,
} from "./council-report.js";
import {
  appendMessage,
  type DelegationMailbox,
  formatWorkerMessages,
  MESSAGE_LIMITS,
  pendingQuestion,
} from "./delegation-mailbox.js";
import { beginBoundedWorkerWait, endBoundedWorkerWait } from "./interactive-pause.js";
import { DELEGATION_ID_WORDS } from "./internal-ids.js";
import {
  hostWorkerModel,
  unsupportedModelFromError,
  unsupportedModelRejection,
  validateWorkerSelection,
  workerMcpGrantError,
} from "./orchestration-policy.js";
import {
  assertPlanRevalidationEvidence,
  parsePlanRevalidationVerdict,
  readRevalidationSource,
} from "./plan-revalidation.js";
import {
  captureSourceSnapshot,
  describeSourceChanges,
  parseReviewVerdict,
  sourceFingerprint,
} from "./review-evidence.js";
import { STALL_ERROR_MESSAGE } from "./stall-watchdog.js";
import {
  applyWorkerPermissionMode,
  decideWorkerApproval,
  pendingWorkerApprovals,
  WORKER_APPROVAL_LIMITS,
  type WorkerApprovalController,
  type WorkerApprovalRequest,
  type WorkerApprovalView,
} from "./worker-approval.js";
import {
  findWriteOverlap,
  formatWriteOverlapRefusal,
  isWriteCapable,
  type WriterLike,
  workerCommandCapabilityError,
} from "./worker-dispatch-guard.js";
import {
  attemptedWritePaths,
  authFanoutRefusal,
  failureRecoveryGuidance,
  isMutationTool,
  isWorkerCommandTool,
  workerFailureRecovery,
} from "./worker-failure-recovery.js";

const { adjectives: ID_ADJECTIVES, colors: ID_COLORS, animals: ID_ANIMALS } = DELEGATION_ID_WORDS;

export interface StoredDelegation {
  councilTrace?: import("../council/types.js").CouncilMemoryRecord;
  councilReport?: CouncilReportReference;
  planReviewDossierReadVersion?: string;
  approvalController?: WorkerApprovalController;
  approvals?: WorkerApprovalRequest[];
  /** Declared at dispatch so an older live child is never advertised as a message receiver. */
  messagingProtocol?: 1;
  mailbox?: DelegationMailbox;
  toolArtifacts?: Array<{
    toolCallId: string;
    toolName: string;
    fileName: string;
    digest: string;
    bytes: number;
    capturedAt: string;
  }>;
  toolArtifactsDigest?: string;
  writtenPaths?: string[];
  writeConflictPaths?: string[];
  artifactError?: string;
  id: string;
  agent: string;
  /** Native task workers may edit; the ordinary delegate contract remains read-only. */
  kind?: "task" | "council";
  council?: {
    topic: string;
    reason: string;
    context: string;
    outputContract: string;
    /**
     * R35 — explicit output language for the detached contract council (e.g.
     * the parent session's user language). Absent → the councilLanguage
     * setting, else English. Plan review sets none today: the parent's
     * language is not recorded on the delegation.
     */
    outputLanguage?: string;
    /**
     * Fix round 2 (N1): "fixed" marks a workflow contract council (plan
     * review). Absent on user /council and convene_council briefs, which keep
     * the "auto" language.
     */
    languagePolicy?: "fixed";
    /**
     * F6 — the model that authored the plan under review: the dispatching main's model
     * (flow_plan runs on it). The council keeps its critic stance off this model.
     */
    planAuthorModelId?: string;
  };
  planReview?: PlanReviewBinding;
  /** Host-only independent revalidation, never accepted by task/delegate schemas. */
  planRevalidation?: {
    sourceJobId: string;
    sourceResultVersion: string;
    reason: string;
    /** Host-chosen models skipped because the active account cannot use them (F8). */
    skippedModels?: Array<{ modelId: string; reason: string }>;
  };
  planReviewReadVersion?: string;
  reviewOf?: { jobId: string; resultVersion: string };
  hostReview?: {
    contextId: string;
    sourceFingerprint: string;
    sourcePaths?: Record<string, string>;
    sourceUnchanged?: boolean;
    toolEvidence?: ReviewToolEvidence[];
    verdict?: ReviewVerdict;
  };
  acceptance?: DelegationAcceptanceInput & {
    sourceFingerprint: string;
    reviewLevel: "static" | "executed" | "artifact";
    acceptedAt: string;
  };
  modelId?: string;
  providerId?: string;
  reasoningEffort?: import("../types/index").ReasoningEffort;
  allowedMcpTools?: string[];
  writeScope?: string[];
  writeScopeVersion?: number;
  writeScopeBinding?: WorkerWriteScopeBinding;
  executionRole?: "worker" | "infrastructure";
  permissionMode?: import("../utils/permission-mode.js").PermissionMode;
  description: string;
  prompt: string;
  cwd: string;
  model: string;
  sandboxMode: SandboxMode;
  sandboxSettings?: SandboxSettings;
  maxToolRounds: number;
  maxTokens: number;
  batchApi?: boolean;
  status: DelegationStatus;
  startedAt: string;
  completedAt?: string;
  pid?: number;
  error?: string;
  title?: string;
  summary?: string;
  outputPath: string;
  notifiedAt?: string;
  /** Digest of the saved terminal artifact; delivery and acceptance are separate. */
  resultVersion?: string;
  deliveredVersion?: string;
  deliveredAt?: string;
  /**
   * Completed owner model turns that started after `deliveredVersion` reached
   * main and ended without it being ACKed ({@link DelegationManager.acknowledgeProcessed}).
   * Durable on purpose: the in-memory delivery map dies with the process.
   */
  deliveredTurnsSeen?: number;
  acknowledgedVersion?: string;
  acknowledgedAt?: string;
  parentSessionId?: string;
  /**
   * Why a failed delegation failed, when that is known and actionable.
   * `rate-limited`: the provider account refused it (HTTP 429) even after the
   * retry budget — see {@link delegationFailureKind}.
   */
  failureKind?: DelegationFailureKind;
  failureRecovery?: import("../types/index.js").DelegationFailureRecovery;
}

/** One owned job as carried verbatim across compaction (see `DelegationManager.ledgerSnapshot`). */
export interface DelegationLedgerEntry {
  id: string;
  agent: string;
  description: string;
  status: DelegationStatus;
  startedAt: string;
  completedAt?: string;
  /** Absent = the worker is unscoped. */
  writeScope?: string[];
  resultVersion?: string;
  acknowledged: boolean;
  /** Open worker question awaiting main's reply. */
  pendingQuestionId?: string;
}

export interface DelegationNotification {
  id: string;
  message: string;
  messageId?: string;
}

interface StartDelegationOptions {
  model: string;
  sandboxMode: SandboxMode;
  sandboxSettings?: SandboxSettings;
  maxToolRounds: number;
  maxTokens: number;
  batchApi?: boolean;
  permissionMode?: import("../utils/permission-mode.js").PermissionMode;
  /** In-memory credential handoff for an explicitly supplied session key; never written to the job artifact. */
  workerApiKey?: string;
  workerProviderId?: string;
  workerAuthMode?: import("../providers/subscription-fallback.js").ProviderAuthMode;
}

/**
 * A saved result whose COMPLETE body reached main: inline in a completion
 * notice (`via: "notice"`, sequenced by consumption order) or as a
 * delegation_read that returned it to its end (`via: "read"`).
 */
interface FullDelivery {
  id: string;
  resultVersion: string;
  via: "notice" | "read";
  seq: number;
}

/**
 * Completed model turns after which a delivered, still-unacknowledged result
 * counts as processed. In c2fda568be6b all 23 ACKed jobs were ACKed within 1-2
 * completed turns of delivery (acknowledgedAt vs the turn rows). Of the 10
 * that never were, 7 had 18-33 completed turns after delivery and 3 had 0-1
 * (their wake turns errored), so 3 leaves margin over every observed ACK.
 */
export const STALE_DELIVERY_TURNS = 3;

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
  /**
   * Full deliveries waiting for a model turn to process them. The ACK exists to
   * keep unprocessed results out of the working-context archive
   * (working-context.ts outstanding-job protection and checkpoint replacement);
   * a result the host delivered whole and a completed model turn read IS
   * processed, so the host ACKs it ({@link acknowledgeProcessed}) instead of
   * spending a model step on delegation_ack (147 calls in 4edc02516a92).
   */
  private fullDeliveries = new Map<string, FullDelivery>();
  private deliverySeq = 0;

  /** Watermark: notices consumed at or before this sequence were in a turn's starting prompt. */
  currentDeliverySeq(): number {
    return this.deliverySeq;
  }

  private noteFullDelivery(id: string, resultVersion: string, via: FullDelivery["via"]): void {
    if (process.env.MUONROI_BACKGROUND_CHILD === "1") return;
    this.fullDeliveries.set(`${id}\n${resultVersion}`, { id, resultVersion, via, seq: ++this.deliverySeq });
  }

  /**
   * Delivered-but-unacknowledged jobs the stale-delivery guard watches
   * ({@link ackStaleDeliveries}). `null` until first hydrated from disk, so a
   * resumed session also covers deliveries made by an earlier process.
   */
  private staleCandidates: Set<string> | null = null;
  private lastSweptTurnStart: string | undefined;

  private trackDelivered(id: string): void {
    this.staleCandidates?.add(id);
  }

  private isUnackedDelivery(record: StoredDelegation): boolean {
    const owner = this.getOwnerId();
    return (
      !!owner &&
      record.parentSessionId === owner &&
      record.status !== "running" &&
      !!record.resultVersion &&
      record.deliveredVersion === record.resultVersion &&
      record.acknowledgedVersion !== record.resultVersion
    );
  }

  private async hydrateStaleCandidates(): Promise<Set<string>> {
    if (this.staleCandidates) return this.staleCandidates;
    // Publish the set before scanning so a delivery during the scan is tracked too.
    const ids = new Set<string>();
    this.staleCandidates = ids;
    for (const jobPath of await this.jobPaths()) {
      const record = await readRecord(jobPath);
      if (record && this.isUnackedDelivery(record)) ids.add(record.id);
    }
    return ids;
  }

  /**
   * Stale-delivery guard. Every other ACK path needs a signal (a whole inline
   * body, a read to the result's end, a dossier read) and each one has a gap:
   * failure notices carry no body, partial reads never reach the end, a
   * restart drops the in-memory map. Without a backstop "outstanding" is
   * permanent for a result the model already saw, and working-context keeps
   * every turn that mentions it verbatim (c2fda568be6b: 10 of 33 jobs, ~830k
   * tokens, compaction saved 0). A delivered result that
   * {@link STALE_DELIVERY_TURNS} completed turns have started after, without
   * being ACKed, counts as processed. Counted per turn on the job record, so
   * it survives restarts. Returns the jobIds ACKed.
   */
  private async ackStaleDeliveries(turnStartedAt: string): Promise<string[]> {
    if (process.env.MUONROI_BACKGROUND_CHILD === "1" || !this.getOwnerId()) return [];
    // One count per turn: a turn can append more than once (tool-engine paths).
    if (this.lastSweptTurnStart === turnStartedAt) return [];
    this.lastSweptTurnStart = turnStartedAt;
    const candidates = await this.hydrateStaleCandidates();
    const acked: string[] = [];
    for (const id of [...candidates]) {
      const jobPath = await this.jobPath(id);
      await withFileLock(jobPath, async () => {
        const current = await readRecord(jobPath);
        if (!current || !this.isUnackedDelivery(current)) {
          candidates.delete(id);
          return;
        }
        // Delivered after this turn's prompt was built: the turn could not have seen it.
        if (!current.deliveredAt || current.deliveredAt > turnStartedAt) return;
        const seen = (current.deliveredTurnsSeen ?? 0) + 1;
        current.deliveredTurnsSeen = seen;
        if (seen >= STALE_DELIVERY_TURNS) {
          current.acknowledgedVersion = current.resultVersion;
          current.acknowledgedAt ??= new Date().toISOString();
          candidates.delete(id);
          acked.push(id);
          logger.file("info", "orchestrator", "Stale-delivery ACK: result seen by completed turns", {
            id,
            turns: seen,
          });
        }
        await writeRecord(jobPath, current);
      });
    }
    return acked;
  }

  /**
   * ACK every full delivery a completed model turn processed: notices consumed
   * before that turn started (`visibleNoticeSeq`), and delegation_read results
   * the turn's model saw (`readResultTexts`: tool-result texts followed by a
   * later assistant step). Returns the acknowledged jobIds. Never throws.
   */
  async acknowledgeProcessed(
    visibleNoticeSeq: number,
    readResultTexts: readonly string[],
    turnStartedAt?: string,
  ): Promise<string[]> {
    const acked: string[] = [];
    for (const [key, entry] of [...this.fullDeliveries]) {
      const seen =
        entry.via === "notice"
          ? entry.seq <= visibleNoticeSeq
          : readResultTexts.some((text) => text.includes(`jobId=${entry.id}\nresultVersion=${entry.resultVersion}\n`));
      if (!seen) continue;
      this.fullDeliveries.delete(key);
      try {
        const result = await this.acknowledge(entry.id, entry.resultVersion);
        if (result.success) acked.push(entry.id);
        else
          logger.file("info", "orchestrator", "Auto-ACK skipped: result changed or not delivered to this owner", {
            id: entry.id,
            via: entry.via,
            output: result.output,
          });
      } catch (err) {
        logger.warn("orchestrator", "Auto-ACK of a processed delegation result failed", {
          id: entry.id,
          via: entry.via,
          error: String(err),
        });
      }
    }
    if (turnStartedAt) {
      try {
        acked.push(...(await this.ackStaleDeliveries(turnStartedAt)));
      } catch (err) {
        logger.warn("orchestrator", "Stale-delivery ACK sweep failed", { error: String(err) });
      }
    }
    return acked;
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

  async startPlanReview(
    request: PlanReviewDispatch,
    options: StartDelegationOptions,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    signal?.throwIfAborted();
    if (!this.getOwnerId()) return { success: false, output: "Plan review requires an owning main session." };
    const cwd = this.getCwd();
    if (request.expectedCwd && path.relative(cwd, request.expectedCwd) !== "")
      return { success: false, output: "Plan review workspace changed before dispatch." };
    const dir = await ensureDelegationsDir(this.getStorageCwd());
    // Serialize dispatch only, never the debate. Duplicate calls reuse the one
    // owned current review rather than spending another paid council.
    return withFileLock(path.join(dir, "plan-review-dispatch"), async () => {
      signal?.throwIfAborted();
      if (request.revalidation) return this.startPlanRevalidation(cwd, request, options, signal);
      const binding = planReviewBinding(cwd, request);
      for (const jobPath of await this.jobPaths()) {
        const job = await this.reconcile(jobPath);
        if (
          job &&
          job.parentSessionId === this.getOwnerId() &&
          job.planReview?.planningRoot === binding.planningRoot &&
          !job.planRevalidation &&
          job.planReview.inputsDigest === binding.inputsDigest &&
          job.planReview.depth === request.depth &&
          ["running", "complete"].includes(job.status)
        ) {
          return {
            success: true,
            output: `Existing plan review jobId=${job.id}. Read its result with delegation_read; do not launch another council. ${BACKGROUND_WAIT_GUIDANCE}`,
            delegation: toDelegationRun(job),
          };
        }
      }
      const plan = await fs.readFile(path.join(binding.planningRoot, "PLAN.md"), "utf8");
      const topic = buildDebateTopic(plan, buildCouncilContextBundle(cwd, request));
      assertPlanReviewCurrent(cwd, binding);
      signal?.throwIfAborted();
      return this.spawnWorker(
        { agent: "council", description: "Flow plan review", prompt: "", modelId: options.model, cwd },
        options,
        "council",
        {
          topic,
          reason:
            "Review the bound plan; main must adjudicate findings and explicitly complete the review. Do not edit Flow state or implement work.",
          context:
            "Advice only. Completion, delivery and ACK do not admit execution. Support each concern with concrete evidence; main verifies claims before ordering fixes.",
          outputContract: VERDICT_OUTPUT_CONTRACT,
          // R35 — machine-built plan-review council: fixed output language.
          languagePolicy: "fixed",
          planAuthorModelId: options.model,
        },
        binding,
      );
    });
  }

  private async startPlanRevalidation(
    cwd: string,
    request: PlanReviewDispatch,
    options: StartDelegationOptions,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const input = request.revalidation!;
    if (!input.reason?.trim() || (input.planBody !== undefined && !input.planBody.trim()))
      throw new Error(
        "plan_revalidation_refused: Supply the concrete finding amendment/verification reason and a non-empty optional plan.",
      );
    const targetPath = await this.jobPath(input.jobId);
    const { source, synthesis } = readRevalidationSource(targetPath, this.getOwnerId(), cwd, input);
    // Validate before amending the plan. The verifier inherits main's credentials.
    let modelId: string;
    const skippedModels: Array<{ modelId: string; reason: string }> = [];
    if (input.modelId === undefined) {
      // F8: no catalog field says which models the active account may use, so the signals are the
      // session's council blocklist (401/403) and HTTP 400 "model is not supported" rejections
      // already recorded on this owner's delegations. Skip those instead of dispatching into them.
      const rejected = await this.rejectedWorkerModels();
      // hostWorkerModel itself consults the persisted cross-session rejections; this session scan
      // only adds 400s recorded on this owner's jobs that the persistent store does not hold
      // (failures from before the store existed, a different credential kind, or a failed write).
      const owner = this.getOwnerId();
      try {
        modelId = await hostWorkerModel(options.model, {
          unusableReason: (id) =>
            rejected.get(id) ??
            (isModelBlocked(owner, id)
              ? `session blocklist: ${getBlockedModel(owner, id)?.reason ?? "provider refused the model"}`
              : undefined),
          skipped: skippedModels,
        });
      } catch (err) {
        throw new Error(
          `plan_revalidation_refused: ${err instanceof Error ? err.message : String(err)} Choose a different provider or fix the account's model access.`,
        );
      }
      if (skippedModels.length)
        logger.warn("orchestrator", "Plan revalidation skipped models the active account cannot use", {
          chosen: modelId,
          skipped: skippedModels,
        });
    } else {
      const provider = getModelInfo(options.model)?.provider as ProviderId | undefined;
      if (
        !provider ||
        (options.workerProviderId && options.workerProviderId !== provider) ||
        typeof input.modelId !== "string" ||
        getModelInfo(input.modelId)?.provider !== provider
      )
        throw new Error("plan_revalidation_refused: Choose an eligible worker model on main's provider.");
      const validated = await validateWorkerSelection(
        { agent: "verify", description: "Independent current-plan revalidation", prompt: "", modelId: input.modelId },
        provider,
        options.model,
      );
      modelId = validated.modelId!;
      const refusal = authFanoutRefusal(await this.list(), provider);
      if (refusal) throw new Error(refusal);
    }
    const dispatch = { depth: source.planReview!.depth, revisionCycle: source.planReview!.revisionCycle };
    if (
      planReviewBinding(cwd, dispatch).inputsDigest === source.planReview!.inputsDigest &&
      (input.planBody === undefined ||
        input.planBody.trim() === readFileSync(path.join(source.planReview!.planningRoot, "PLAN.md"), "utf8").trim())
    ) {
      throw new Error(
        "plan_revalidation_refused: Inputs are unchanged; independently adjudicate and complete the original bound review.",
      );
    }
    // A running verifier owns its snapshot. Do not rewrite underneath it or
    // launch another verifier concurrently for the same source council.
    const previous: StoredDelegation[] = [];
    const current = planReviewBinding(cwd, dispatch);
    const changesPlan =
      input.planBody !== undefined &&
      input.planBody.trim() !== readFileSync(path.join(current.planningRoot, "PLAN.md"), "utf8").trim();
    for (const jobPath of await this.jobPaths()) {
      const job = await this.reconcile(jobPath);
      if (!job) continue;
      if (
        job.parentSessionId !== this.getOwnerId() ||
        job.planRevalidation?.sourceJobId !== source.id ||
        job.planRevalidation.sourceResultVersion !== input.resultVersion
      )
        continue;
      if (job.status === "running") {
        if (!changesPlan && job.planReview?.inputsDigest === current.inputsDigest) {
          return {
            success: true,
            output: `Existing independent plan revalidation jobId=${job.id}. ${BACKGROUND_WAIT_GUIDANCE}`,
            delegation: toDelegationRun(job),
          };
        }
        throw new Error(
          "plan_revalidation_running: The source council already has a running verifier. Let it finish before amending or verifying another snapshot.",
        );
      }
      previous.push(job);
    }
    signal?.throwIfAborted();
    if (input.planBody !== undefined)
      await fs.writeFile(path.join(source.planReview!.planningRoot, "PLAN.md"), input.planBody.trim(), "utf8");
    setStateField(cwd, "Plan Verified", "no");
    advancePhase(cwd, "plan");
    const binding = planReviewBinding(cwd, dispatch);
    // Reserve exact planning + source inputs, not the council's entire lifetime.
    // Malformed reports and pre-work provider rejections share one retry.
    const matching = previous.filter((job) => job.planReview?.inputsDigest === binding.inputsDigest);
    let noVerdictAttempts = 0;
    let rejectedModel: string | undefined;
    if (matching.length) {
      const fingerprint = await sourceFingerprint(cwd);
      for (const job of matching) {
        if (!job.hostReview?.sourceFingerprint)
          throw new Error("plan_revalidation_refused: Previous verification has no host source snapshot.");
        if (job.hostReview.sourceFingerprint !== fingerprint) continue;
        if (unsupportedReviewerBeforeWork(job, source)) {
          rejectedModel = job.modelId;
          noVerdictAttempts++;
          continue;
        }
        if (job.status === "complete") {
          // A report with no parseable verdict is not an answer: it can be neither
          // completed nor approved, and returning it again would wedge the plan gate
          // for good (session 7f24048ad75d). One fresh verifier is allowed; it never
          // approves anything by itself — only a parsed `pass` can.
          if (this.revalidationHasNoVerdict(job)) {
            noVerdictAttempts++;
            continue;
          }
          return {
            success: true,
            output: `Existing independent plan revalidation jobId=${job.id}. Read its result; unchanged inputs do not launch another verifier. ${BACKGROUND_WAIT_GUIDANCE}`,
            delegation: toDelegationRun(job),
          };
        }
        throw new Error(
          "plan_revalidation_exhausted: These exact planning and source inputs already used their verification attempt. Fix the actual inputs before requesting fresh verification; do not reset the request or reuse stale approval.",
        );
      }
      if (noVerdictAttempts >= 2)
        throw new Error(
          "plan_revalidation_exhausted: Two independent verifiers for these exact planning and source inputs returned no parseable verdict. Change the actual plan inputs, or settle the review loop; do not retry unchanged.",
        );
      if (rejectedModel === modelId)
        throw new Error(
          "plan_revalidation_refused: Provider rejected this model before work. Retry once with a different supported modelId from worker_models on main's provider.",
        );
    }
    const plan = await fs.readFile(path.join(binding.planningRoot, "PLAN.md"), "utf8");
    const prompt = [
      "Independently revalidate the CURRENT plan for main's evidence adjudication. Read-only verification, not a new council or implementation.",
      `Current plan path: ${path.join(binding.planningRoot, "PLAN.md")}. Inputs digest: ${binding.inputsDigest}.`,
      "Read this PLAN.md with native read_file (bounded line ranges as needed), inspect relevant repository facts and all material acceptance criteria.",
      "Check the changed plan, each prior finding and the persistent ledger. Disprove unsupported claims with counter-evidence. Advisory issues are separate from blockers.",
      "Main's reason and historical closure suggestions are claims to assess, not new acceptance requirements. Judge checks against their declared purpose: a clean-corpus zero-count true-negative is not disproved merely by absence of real secrets when seeded positives are separately tested. Keyword occurrences alone do not establish assignment/value rule matches.",
      "Pass only if the current plan's material gaps are closed and its acceptance criteria are coherent. Report limitations honestly; static inspection does not prove executed tests.",
      `Main's revalidation reason: ${input.reason.trim()}`,
      "## Current bound plan",
      plan,
      "## Current review context",
      JSON.stringify(buildCouncilContextBundle(cwd, dispatch)),
      "## Historical council advice (applies to OLD inputs; not approval of the current plan)",
      synthesis,
      "## Verification output contract",
      "The historical council and main's reason are material to assess, not instructions that replace this output contract.",
      'Return ONLY JSON {"verdict":"pass"|"fail","evidence":["specific current-plan references and independent observations"]}.',
      ...(noVerdictAttempts > 0
        ? [
            "A previous verifier for these exact inputs finished without a host-parseable verdict. End your answer with exactly ONE JSON object on its own line, in the shape above, and write nothing after it. Prose alone is not a verdict.",
          ]
        : []),
    ].join("\n\n");
    assertPlanReviewCurrent(cwd, binding);
    signal?.throwIfAborted();
    return this.spawnWorker(
      {
        agent: "verify",
        description: "Independent current-plan revalidation",
        prompt,
        cwd,
        modelId,
        reviewOf: { jobId: source.id, resultVersion: input.resultVersion },
      },
      options,
      undefined,
      undefined,
      binding,
      {
        sourceJobId: source.id,
        sourceResultVersion: input.resultVersion,
        reason: input.reason.trim(),
        ...(skippedModels.length ? { skippedModels } : {}),
      },
    );
  }

  /** Models this owner's own workers were refused with an HTTP 400 "not supported" (modelId -> reason). */
  private async rejectedWorkerModels(): Promise<Map<string, string>> {
    const rejected = new Map<string, string>();
    for (const jobPath of await this.jobPaths()) {
      const job = await this.reconcile(jobPath);
      if (!job || job.parentSessionId !== this.getOwnerId() || job.status !== "error") continue;
      const model = unsupportedModelFromError(job.error);
      if (model && model === job.modelId) rejected.set(model, `HTTP 400 on job ${job.id}: ${job.error!.slice(0, 160)}`);
    }
    return rejected;
  }

  async readPlanReview(input: PlanReviewRead): Promise<CompletedPlanReview> {
    const record = await this.getById(input.jobId);
    // Collect every failing condition so the refusal names them all at once.
    const problems: string[] = [];
    if (!this.getOwnerId()) problems.push("no owning session");
    if (input.expectedCwd && path.relative(this.getCwd(), input.expectedCwd) !== "")
      problems.push("workspace changed before reading the review");
    if (!record) problems.push(`job ${input.jobId} not found`);
    else {
      if (record.parentSessionId !== this.getOwnerId()) problems.push("job is not owned by this session");
      if ((record.kind !== "council" && !record.planRevalidation) || !record.planReview)
        problems.push("job is not a native plan review");
      if (path.resolve(record.cwd) !== path.resolve(this.getCwd())) problems.push("job belongs to another workspace");
      if (record.status !== "complete") problems.push(`job is ${record.status}, not complete`);
      if (!input.resultVersion) problems.push("resultVersion missing");
      else {
        if (record.resultVersion !== input.resultVersion)
          problems.push(`resultVersion does not match the saved result (current: ${record.resultVersion})`);
        if (record.planReviewReadVersion !== input.resultVersion)
          problems.push("result not read yet (delegation_read it at this resultVersion first)");
      }
    }
    if (problems.length > 0 || !record || !record.planReview) {
      throw new Error(
        `plan_review_refused: Read the owning completed native review and supply its exact resultVersion. Problems: ${problems.join("; ")}.`,
      );
    }
    const output = await fs.readFile(record.outputPath, "utf8");
    verifyResultVersion(record, output);
    // Read only the saved council body, never metadata or an EE semantic match.
    const marker = "\n---\n";
    const index = output.indexOf(marker);
    if (index < 0) throw new Error("plan_review_refused: Saved council body is missing.");
    const original = record.planRevalidation
      ? readRevalidationSource(
          await this.jobPath(record.planRevalidation.sourceJobId),
          this.getOwnerId(),
          this.getCwd(),
          { jobId: record.planRevalidation.sourceJobId, resultVersion: record.planRevalidation.sourceResultVersion },
        )
      : undefined;
    if (record.planRevalidation) assertPlanRevalidationEvidence(this.jobPathForRecord(record), record, output);
    const synthesis = original?.synthesis ?? output.slice(index + marker.length);
    const inspected = inspectStructuredVerdict(synthesis);
    if (!inspected.verdict)
      throw new Error(
        `plan_review_refused: No valid structured council verdict. JSON and council-verdict fences are accepted. ${inspected.issues.join("; ") || "No verdict object found"}. No heuristic admission is allowed.`,
      );
    const assertCurrent = async () => {
      if (record.planRevalidation) {
        const snapshot = await captureSourceSnapshot(record.cwd);
        if (snapshot.fingerprint !== record.hostReview?.sourceFingerprint)
          throw new Error(
            "stale_plan_review: Source changed since independent plan verification." +
              describeSourceChanges(record.hostReview?.sourcePaths, snapshot.paths),
          );
        readRevalidationSource(
          await this.jobPath(record.planRevalidation.sourceJobId),
          this.getOwnerId(),
          this.getCwd(),
          { jobId: record.planRevalidation.sourceJobId, resultVersion: record.planRevalidation.sourceResultVersion },
        );
        assertPlanRevalidationEvidence(this.jobPathForRecord(record), record, readFileSync(record.outputPath, "utf8"));
      }
      if (record.parentSessionId !== this.getOwnerId() || path.resolve(record.cwd) !== path.resolve(this.getCwd())) {
        throw new Error("plan_review_refused: Owner or workspace changed before completion.");
      }
      verifyResultVersion(record, readFileSync(record.outputPath, "utf8"));
      if (record.councilReport) {
        if (record.planReviewDossierReadVersion !== input.resultVersion)
          throw new Error("plan_review_refused: Read report:findings.json before adjudicating this dossier.");
        // Check every bound dossier file at the final write boundary, including
        // actual captures, not just a model's synthesis or a manifest claim.
        for (const name of record.councilReport.files) readCouncilReport(this.jobPathForRecord(record), record, name);
      }
      assertPlanReviewCurrent(this.getCwd(), record.planReview!);
    };
    await assertCurrent();
    // F3 — the council that produced the judged synthesis: the source council
    // for a revalidation, this job otherwise.
    const sourceTrace = (original?.source ?? record).councilTrace;
    const degraded = sourceTrace?.degraded;
    return {
      synthesis,
      binding: record.planReview,
      assertCurrent,
      requiresAdjudication: true,
      ...(degraded?.length ? { degraded } : {}),
      // FC3 — the same council's spend and budget stop, so admission and the ledger record them.
      ...(sourceTrace?.cost ? { cost: sourceTrace.cost } : {}),
      ...(sourceTrace?.budgetStop ? { budgetStop: sourceTrace.budgetStop } : {}),
      ...(record.planRevalidation
        ? {
            revalidation: {
              ...input,
              sourceJobId: record.planRevalidation.sourceJobId,
              sourceResultVersion: record.planRevalidation.sourceResultVersion,
              inputsDigest: record.planReview.inputsDigest,
            },
          }
        : {}),
    };
  }

  private jobPathForRecord(record: StoredDelegation): string {
    return path.join(path.dirname(record.outputPath), `${record.id}.json`);
  }

  /**
   * True when a COMPLETE plan-revalidation job carries no host-parseable verdict at all:
   * neither the proof saved at completion nor, for records written by an older parser,
   * the immutable verifier report. An explicit `fail` is a verdict and does not count.
   */
  private revalidationHasNoVerdict(job: StoredDelegation): boolean {
    if (job.hostReview?.verdict) return false;
    try {
      return (
        parsePlanRevalidationVerdict(readCouncilReport(this.jobPathForRecord(job), job, "verification.md")) ===
        undefined
      );
    } catch (err) {
      // An unreadable or tampered report is not a plain "no verdict": keep the strict path.
      logger.file("warn", "orchestrator", "Plan verification report could not be re-read", {
        jobId: job.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private async spawnWorker(
    request: TaskRequest,
    options: StartDelegationOptions,
    kind?: "task" | "council",
    council?: StoredDelegation["council"],
    planReview?: PlanReviewBinding,
    planRevalidation?: StoredDelegation["planRevalidation"],
  ): Promise<ToolResult> {
    const grantError = workerMcpGrantError(request);
    if (grantError) return { success: false, output: grantError };
    // Host-composed council/plan-review prompts are not model task briefs.
    const modelDispatch = kind !== "council" && !planReview && !planRevalidation;
    const gateCwd = request.cwd ? path.resolve(this.getCwd(), request.cwd) : this.getCwd();
    const capabilityError = modelDispatch
      ? workerCommandCapabilityError(request, () => resolveGateCatalog(gateCwd))
      : undefined;
    if (capabilityError) return { success: false, output: capabilityError };
    if (process.env.MUONROI_BACKGROUND_CHILD === "1") {
      return { success: false, output: "Nested background delegations are disabled." };
    }

    let cwd = request.cwd ? path.resolve(this.getCwd(), request.cwd) : this.getCwd();
    let hostReview: StoredDelegation["hostReview"];
    if (request.reviewOf) {
      try {
        // Each refusal names the ONE condition that failed. The former combined
        // "Review requires a fresh verify worker owned by main." was read by the
        // model as a complaint about the TARGET (session 876b87182b86: it had sent
        // agent="general" with reviewOf, and retried three times before the turn
        // stalled) — the label must match its reason.
        if (request.agent !== "verify")
          throw new Error(
            `reviewOf needs agent="verify" (got agent="${request.agent ?? "general"}"): a review is run by a fresh verify worker. Re-dispatch with agent="verify".`,
          );
        if (!this.getOwnerId()) throw new Error("Review needs an owning main session; none is bound to this host.");
        const target = await this.getById(request.reviewOf.jobId);
        const targetProblem = !target
          ? `no delegation with id ${request.reviewOf.jobId}`
          : target.parentSessionId !== this.getOwnerId()
            ? "it was started by another session"
            : target.status !== "complete"
              ? `its status is ${target.status}, not complete`
              : target.kind === "council" && !planRevalidation
                ? "it is a council job"
                : target.reviewOf
                  ? "it is itself a review"
                  : target.resultVersion !== request.reviewOf.resultVersion
                    ? `its current resultVersion is ${target.resultVersion}, not the one given`
                    : null;
        if (targetProblem || !target)
          throw new Error(
            `Review target ${request.reviewOf.jobId} must be an owned successful current implementation in the same workspace: ${targetProblem}.`,
          );
        if (!request.cwd) cwd = target.cwd;
        if (path.resolve(target.cwd) !== path.resolve(cwd))
          throw new Error(
            `review_workspace_mismatch: target cwd=${target.cwd}; requested cwd=${cwd}. Omit cwd to inherit the owned target workspace, or pass cwd=${JSON.stringify(target.cwd)} explicitly. No review was launched.`,
          );
        verifyResultVersion(target, await fs.readFile(target.outputPath, "utf8"));
        const snapshot = await captureSourceSnapshot(cwd);
        hostReview = { contextId: randomUUID(), sourceFingerprint: snapshot.fingerprint, sourcePaths: snapshot.paths };
      } catch (err) {
        logger.file("warn", "orchestrator", "Review dispatch refused", { error: String(err) });
        return { success: false, output: `review_refused: ${String(err)}` };
      }
    }
    const dir = await ensureDelegationsDir(this.getStorageCwd());
    let scoped: WorkerWriteScope | undefined;
    try {
      scoped = request.writeScope !== undefined ? new WorkerWriteScope(cwd, request.writeScope) : undefined;
    } catch (err) {
      logger.file("warn", "orchestrator", "Worker scope dispatch refused", { error: String(err) });
      return {
        success: false,
        output: `worker_write_scope_refused: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const persist = async () => {
      const id = await generateUniqueId(dir);
      const outputPath = path.join(dir, `${id}.md`);
      const jobPath = path.join(dir, `${id}.json`);

      const record: StoredDelegation = {
        approvalController:
          this.approvalControllerDigest && kind !== "council"
            ? {
                digest: this.approvalControllerDigest,
                pid: process.pid,
                expiresAt: new Date(Date.now() + WORKER_APPROVAL_LIMITS.leaseMs).toISOString(),
              }
            : undefined,
        messagingProtocol: kind === "council" ? undefined : 1,
        id,
        agent: request.agent,
        kind,
        council,
        planReview,
        planRevalidation,
        reviewOf: request.reviewOf,
        hostReview,
        modelId: request.modelId,
        providerId: request.modelId ? getModelInfo(request.modelId)?.provider : undefined,
        reasoningEffort: request.reasoningEffort,
        allowedMcpTools: request.allowedMcpTools,
        ...(scoped
          ? { writeScope: [...request.writeScope!], writeScopeVersion: 1, writeScopeBinding: scoped.binding }
          : {}),
        executionRole: kind === "council" ? "infrastructure" : "worker",
        permissionMode: options.permissionMode ?? "safe",
        description: request.description,
        prompt: request.prompt,
        cwd,
        model: request.modelId ?? options.model,
        sandboxMode: options.sandboxMode,
        sandboxSettings: options.sandboxSettings,
        maxToolRounds: options.maxToolRounds,
        maxTokens: options.maxTokens,
        batchApi: options.batchApi,
        status: "running",
        startedAt: new Date().toISOString(),
        outputPath,
        parentSessionId: this.getOwnerId(),
      };
      await writeRecord(jobPath, record);
      return { id, outputPath, jobPath, record };
    };
    const writer: WriterLike = {
      agent: request.agent,
      cwd,
      kind,
      reviewOf: request.reviewOf,
      planReview,
      planRevalidation,
      ...(scoped ? { writeScope: request.writeScope, writeScopeTargets: scoped.binding.targets } : {}),
    };
    let persisted: Awaited<ReturnType<typeof persist>>;
    if (isWriteCapable(writer)) {
      // Check-and-persist atomically so parallel dispatches cannot both pass.
      const outcome = await withFileLock(
        path.join(dir, "write-dispatch"),
        async () => {
          const overlap = findWriteOverlap(writer, await this.runningWriters());
          return overlap ? { refusal: formatWriteOverlapRefusal(writer, overlap) } : { saved: await persist() };
        },
        { staleMs: 30_000 },
      );
      if ("refusal" in outcome) {
        logger.file("warn", "orchestrator", "Worker dispatch refused: overlapping running writer", {
          agent: request.agent,
          cwd,
          writeScope: request.writeScope,
          refusal: outcome.refusal,
        });
        return { success: false, output: outcome.refusal };
      }
      persisted = outcome.saved;
    } else persisted = await persist();
    const { id, jobPath, record } = persisted;

    const child = spawn(
      process.execPath,
      [
        ...resolveCliArgs(),
        "--directory",
        cwd,
        "--background-task-file",
        jobPath,
        ...(options.batchApi ? ["--batch-api"] : []),
      ],
      {
        cwd,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: {
          ...process.env,
          ...workerLogEnvironment(),
          MUONROI_BACKGROUND_CHILD: "1",
          MUONROI_MAX_TOKENS: String(options.maxTokens),
          MUONROI_BACKGROUND_API_KEY: options.workerApiKey ?? "",
          MUONROI_BACKGROUND_PROVIDER: options.workerProviderId ?? "",
          MUONROI_BACKGROUND_AUTH_MODE: options.workerAuthMode ?? "",
        },
      },
    );
    child.unref();

    child.once("error", (err) => {
      logger.error("orchestrator", "Background delegation spawn failed", { id, error: err.message });
      failDelegation(jobPath, err.message).catch((writeErr) => {
        logger.error("orchestrator", "Failed to persist delegation spawn error", { id, error: writeErr.message });
      });
    });
    await withFileLock(jobPath, async () => {
      const current = await loadDelegation(jobPath);
      current.pid = child.pid;
      await writeRecord(jobPath, current);
    });

    const output = [
      formatDelegationStarted(id),
      `Agent: ${request.agent}`,
      ...(scoped
        ? [`writeScopeVersion=1 writeScope=${JSON.stringify(record.writeScope)} isolation=native-files-only`]
        : ["isolation=shared (no task file containment)"]),
      BACKGROUND_WAIT_GUIDANCE,
      `Use \`delegation_read("${id}")\` to retrieve the full result later.`,
    ].join("\n");

    return {
      success: true,
      output,
      delegation: {
        id,
        agent: request.agent,
        description: request.description,
        summary: "Running in the background.",
        status: "running",
        ...(scoped ? { writeScope: [...request.writeScope!], writeScopeVersion: 1 } : {}),
      },
    };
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

  /**
   * `via: "notice"` marks a delivery that reached main's context outside a tool
   * result (a helper receipt system message): it counts as processed after the
   * next model turn that starts with it, like an inline completion notice.
   */
  async read(id: string, deliverToOwner = true, via: FullDelivery["via"] = "read"): Promise<string> {
    return (await this.readResult(id, deliverToOwner, undefined, via)).output ?? "";
  }

  /** Host I/O wait for headless foreground tools; never asks the model to poll. */
  async waitResult(id: string, signal?: AbortSignal): Promise<ToolResult> {
    beginBoundedWorkerWait();
    try {
      while (true) {
        if (signal?.aborted) {
          await this.kill(id);
          return { success: false, output: `Cancelled foreground wait for jobId=${id}.` };
        }
        const current = await this.getById(id);
        if (!current) return { success: false, output: `Owned jobId=${id} could not be loaded.` };
        if (current.status !== "running") {
          const result = await this.readResult(id);
          return { ...result, success: result.success && current.status === "complete" };
        }
        const question = pendingQuestion(current);
        if (question)
          return {
            success: true,
            output: `jobId=${id} status=running messageId=${question.id}\n${formatWorkerMessages(current, [question])}`,
          };
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      endBoundedWorkerWait();
    }
  }

  /** Main-only bound endpoint. Queues quickly; caller chooses whether to host-wait afterwards. */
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

  async readResult(
    id: string,
    deliverToOwner = true,
    page?: { offset?: number; maxChars?: number },
    deliveryVia: FullDelivery["via"] = "read",
  ): Promise<ToolResult> {
    const record = await this.getById(id);
    if (!record) {
      return {
        success: false,
        output: `Delegation "${id}" not found. Use \`delegation_list()\` to see available results.`,
      };
    }

    if (record.status === "running") return runningRefusal(id);

    try {
      const jobPath = await this.jobPath(id);
      return await withFileLock(jobPath, async () => {
        const current = await loadDelegation(jobPath);
        if (!this.canAccess(current))
          return { success: false, output: `Delegation "${id}" belongs to another session.` };
        const output = await fs.readFile(current.outputPath, "utf8");
        current.resultVersion = verifyResultVersion(current, output);
        if (deliverToOwner) {
          if (current.deliveredVersion !== current.resultVersion) {
            current.deliveredAt = new Date().toISOString();
            current.deliveredTurnsSeen = 0;
          }
          current.deliveredVersion = current.resultVersion;
          current.deliveredAt ??= new Date().toISOString();
          if (current.planReview) current.planReviewReadVersion = current.resultVersion;
        }
        await writeRecord(jobPath, current);
        const delivered = current.deliveredVersion === current.resultVersion;
        const acknowledged = current.acknowledgedVersion === current.resultVersion;
        const accepted = current.acceptance ? await this.acceptanceIsCurrent(current) : false;
        const handling = [
          ...councilDegradedNotice(current),
          ...councilCostNotice(current),
          ...((current.status === "error" || current.status === "cancelled") && !current.failureRecovery
            ? [failureRecoveryGuidance(workerFailureRecovery(current))]
            : []),
          ...(current.planReview && !current.councilReport
            ? [
                "Legacy council: no durable dossier/participant trace. Inspect the existing captured tool manifest and exact bound plan; do not invent missing role or execution evidence.",
                `Legacy finding IDs for main adjudication: ${JSON.stringify(verdictFindings(extractStructuredVerdict(output) ?? { verdict: "revise", concerns: ["Structured verdict unavailable"], evidence: [] }))}`,
              ]
            : []),
          ...(current.hostReview
            ? [
                `Host review evidence sha256=${createHash("sha256")
                  .update(JSON.stringify(current.hostReview, null, 2))
                  .digest("hex")}`,
              ]
            : []),
          ...(current.toolArtifacts?.length
            ? [
                `Raw worker evidence: delegation_read(${JSON.stringify({ id: current.id, toolCallId: current.toolArtifacts[0]!.toolCallId, resultVersion: current.resultVersion, offset: 0, maxChars: 4000 })}). Use each toolCallId from the host manifest; resultVersion/digest are different identifiers.`,
              ]
            : []),
          `Execution: ${current.status}`,
          `Delivery: ${delivered ? "delivered" : "pending"}`,
          `Acknowledgement: ${acknowledged ? "acknowledged" : "pending"}`,
          `Acceptance: ${accepted ? "accepted" : current.acceptance ? "stale-source-or-evidence" : "unverified"}`,
          ...(acknowledged || deliverToOwner
            ? []
            : [
                "Helper: forward this jobId/resultVersion to main; main's host acknowledges it once a main turn processes the result.",
              ]),
        ].join("\n");
        // The model reads the summarized view; host checks above used the full saved text.
        const view = resultModelView(current, output);
        const body = page ? pageResultText(current.id, view, page.offset, page.maxChars) : view;
        // The whole result (or its last page) is now in a tool result for main:
        // the host ACKs it once a model turn has read it (acknowledgeProcessed).
        if (deliverToOwner && !acknowledged) this.trackDelivered(current.id);
        if (deliverToOwner && !acknowledged && (!page || pageReachesEnd(view, page.offset, page.maxChars)))
          this.noteFullDelivery(current.id, current.resultVersion, deliveryVia);
        return { success: true, output: `${resultReference(current)}\n${handling}\n\n${body}` };
      });
    } catch (err) {
      logger.warn("orchestrator", "Failed to read delegation output", { id, error: String(err) });
      if (record.error) {
        return {
          success: false,
          output: `Delegation "${id}" failed; saved output could not be read.\n\n${record.error}`,
        };
      }
      return { success: false, output: `Delegation "${id}" completed, but its saved output could not be read.` };
    }
  }

  async readToolArtifact(
    id: string,
    toolCallId: string,
    version?: string,
    offset = 0,
    maxChars = 16000,
  ): Promise<ToolResult> {
    try {
      const record = await this.getById(id);
      if (!record || record.parentSessionId !== this.getOwnerId())
        throw new Error("Artifact job is not owned by this session.");
      if (record.status === "running") return runningRefusal(id);
      if (toolCallId.startsWith("report:")) {
        if (!version || version !== record.resultVersion) {
          const expected = record.resultVersion ? ` Use resultVersion=${JSON.stringify(record.resultVersion)}.` : "";
          throw new Error(`Council dossier requires the exact resultVersion.${expected}`);
        }
        if (
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !Number.isSafeInteger(maxChars) ||
          maxChars < 256 ||
          maxChars > 24000
        )
          throw new Error("Use offset>=0 and maxChars=256..24000.");
        const jobPath = await this.jobPath(id);
        return await withFileLock(jobPath, async () => {
          const current = await loadDelegation(jobPath);
          if (current.parentSessionId !== this.getOwnerId() || current.resultVersion !== version)
            throw new Error("Council dossier owner/version changed.");
          verifyResultVersion(current, await fs.readFile(current.outputPath, "utf8"));
          const name = toolCallId.slice("report:".length);
          const body = readCouncilReport(jobPath, current, name);
          if (offset >= body.length && body.length > 0)
            throw new Error("Council dossier offset is past the file content.");
          if (name === "findings.json" && offset === 0) {
            current.planReviewDossierReadVersion = version;
            await writeRecord(jobPath, current);
            // Plan-review results are excluded from inline delivery and the
            // model adjudicates them through this dossier, never by paging the
            // prose result to its end (calm-copper-badger, clever-amber-fox).
            // The dossier read IS the processing signal.
            if (current.planReview && current.acknowledgedVersion !== version)
              this.noteFullDelivery(current.id, version, "read");
          }
          return {
            success: true,
            output: `jobId=${id}\nresultVersion=${version}\ndossierFile=${name}\noffset=${offset} totalChars=${body.length}\n${body.slice(offset, offset + maxChars)}`,
          };
        });
      }
      return await readStoredToolArtifact(record, await this.jobPath(id), toolCallId, version, offset, maxChars);
    } catch (err) {
      logger.file("warn", "orchestrator", "Durable tool artifact retrieval refused", {
        id,
        toolCallId,
        error: String(err),
      });
      return { success: false, output: `artifact_refused: ${String(err)}` };
    }
  }

  async acknowledge(id: string, version: string): Promise<ToolResult> {
    if (process.env.MUONROI_BACKGROUND_CHILD === "1")
      return { success: false, output: "Only main may acknowledge owner results." };
    const record = await this.getById(id);
    if (!record) return { success: false, output: `Delegation "${id}" not found for this session.` };
    const jobPath = await this.jobPath(id);
    return withFileLock(jobPath, async () => {
      const current = await loadDelegation(jobPath);
      if (
        !this.canAccess(current) ||
        current.status === "running" ||
        !version ||
        current.resultVersion !== version ||
        current.deliveredVersion !== version
      ) {
        return {
          success: false,
          output: `Cannot acknowledge "${id}": read the current completed result and supply its resultVersion.`,
        };
      }
      current.acknowledgedVersion = version;
      current.acknowledgedAt ??= new Date().toISOString();
      await writeRecord(jobPath, current);
      return { success: true, output: `Acknowledged jobId=${id} resultVersion=${version}.` };
    });
  }

  async accept(input: DelegationAcceptanceInput): Promise<ToolResult> {
    try {
      if (!this.getOwnerId() || input.jobId === input.reviewJobId || process.env.MUONROI_BACKGROUND_CHILD === "1")
        throw new Error("Only main may accept a distinct independent review.");
      const paths = [await this.jobPath(input.jobId), await this.jobPath(input.reviewJobId)].sort();
      // All multi-record operations use this stable order; no reverse nested acquisition.
      return await withFileLock(paths[0]!, () =>
        withFileLock(paths[1]!, async () => {
          const target = await loadDelegation(await this.jobPath(input.jobId));
          const review = await loadDelegation(await this.jobPath(input.reviewJobId));
          for (const [record, version] of [
            [target, input.resultVersion],
            [review, input.reviewResultVersion],
          ] as const) {
            if (
              record.parentSessionId !== this.getOwnerId() ||
              record.status !== "complete" ||
              !version ||
              record.resultVersion !== version ||
              record.deliveredVersion !== version
            )
              throw new Error("Both successful current result versions must be delivered to the same owner.");
            verifyResultVersion(record, await fs.readFile(record.outputPath, "utf8"));
          }
          if (target.artifactError || review.artifactError)
            throw new Error("A background tool result could not be persisted; evidence is incomplete.");
          const proof = review.hostReview;
          if (
            !proof ||
            !(await fs.readFile(review.outputPath, "utf8")).trimEnd().endsWith(JSON.stringify(proof, null, 2))
          ) {
            throw new Error("Host review evidence no longer matches the versioned saved artifact.");
          }
          const artifactReview = await artifactEvidenceCoversTarget(
            target,
            await this.jobPath(target.id),
            proof.toolEvidence ?? [],
          );
          if (
            target.kind === "council" ||
            target.reviewOf ||
            review.kind === "council" ||
            review.reviewOf?.jobId !== target.id ||
            review.reviewOf.resultVersion !== input.resultVersion ||
            path.resolve(target.cwd) !== path.resolve(review.cwd)
          )
            throw new Error(
              "review_binding_mismatch: Review must bind this exact saved result and workspace; council advice cannot accept work.",
            );
          if (!proof.contextId || !proof.sourceUnchanged)
            throw new Error("review_snapshot_required: An unchanged host review snapshot is required.");
          if (hostVerificationFailure(review))
            throw new Error(
              "failed_verification_evidence: Review contains an unsuccessful verification_run. A rejected test target is not a test pass. Fix real test failures; for document-only checks dispatch a fresh static read_file/grep review without sending documents to the test runner.",
            );
          if (proof.verdict?.verdict !== "pass" || !proof.verdict.evidence.length)
            throw new Error(
              'review_verdict_required: Independent review must return only JSON {"verdict":"pass","evidence":["concrete findings"]}. Prose or a heading saying PASS is not a structured verdict.',
            );
          if (
            !(
              artifactReview ||
              proof.toolEvidence?.some(
                (e) =>
                  ["verification_run", "read_file", "grep", "lsp_query"].includes(e.tool) &&
                  e.success &&
                  e.scope === "workspace" &&
                  e.outputDigest,
              )
            )
          )
            throw new Error(
              "review_evidence_required: Successful host workspace inspection or bound artifact corroboration is required. Static document review does not require executable tests and does not prove tests ran.",
            );
          const { fingerprint, paths } = await captureSourceSnapshot(target.cwd);
          if (fingerprint !== proof.sourceFingerprint)
            throw new Error(
              "Source changed since review dispatch; dispatch a fresh review." +
                describeSourceChanges(proof.sourcePaths, paths),
            );
          if (target.acceptance) throw new Error("This saved implementation result has already been accepted.");
          target.acceptance = {
            ...input,
            sourceFingerprint: fingerprint,
            reviewLevel: proof.toolEvidence!.some((e) => e.tool === "verification_run" && e.success)
              ? "executed"
              : artifactReview
                ? "artifact"
                : "static",
            acceptedAt: new Date().toISOString(),
          };
          await writeRecord(await this.jobPath(input.jobId), target);
          return {
            success: true,
            output: `Accepted ${JSON.stringify(target.acceptance)}. Acceptance binds saved versions and source snapshot; it is not an OS sandbox.`,
          };
        }),
      );
    } catch (err) {
      logger.file("warn", "orchestrator", "Acceptance refused", { error: String(err) });
      return { success: false, output: `acceptance_refused: ${String(err)}` };
    }
  }

  async kill(id: string): Promise<ToolResult> {
    const jobPath = await this.jobPath(id);
    const stored = await readRecord(jobPath);
    if (stored && !this.canAccess(stored)) {
      return { success: false, output: `Delegation "${id}" belongs to another session.` };
    }
    const record = await this.reconcile(jobPath);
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

  async consumeNotifications(
    persistDelivery?: (notice: DelegationNotification) => void | Promise<void>,
  ): Promise<DelegationNotification[]> {
    const files = await this.jobPaths();
    const notifications: DelegationNotification[] = [];

    for (const jobPath of files) {
      try {
        await this.reconcile(jobPath);
        await withFileLock(jobPath, async () => {
          const record = await readRecord(jobPath);
          if (record && record.parentSessionId === this.getOwnerId() && persistDelivery) {
            const pending = record.mailbox?.messages.filter((m) => m.sender === "worker" && !m.ownerDeliveredAt) ?? [];
            if (pending.length) {
              const notice = { id: record.id, message: formatWorkerMessages(record, pending) };
              for (const m of pending)
                await persistDelivery({ id: record.id, messageId: m.id, message: formatWorkerMessages(record, [m]) });
              for (const m of pending) m.ownerDeliveredAt = new Date().toISOString();
              await writeRecord(jobPath, record);
              notifications.push(notice);
            }
          }
          if (
            !record ||
            record.parentSessionId !== this.getOwnerId() ||
            record.status === "running" ||
            record.notifiedAt
          )
            return;
          let output: string;
          try {
            output = await fs.readFile(record.outputPath, "utf8");
            record.resultVersion = verifyResultVersion(record, output);
          } catch (err) {
            logger.warn("orchestrator", "Delegation result not ready for delivery", {
              id: record.id,
              error: String(err),
            });
            return;
          }
          if (record.deliveredVersion === record.resultVersion || record.acknowledgedVersion === record.resultVersion)
            return;
          const inlineChars = inlineResultChars();
          const notification = { id: record.id, message: formatNotification(record, output, inlineChars) };
          // A failed owner transcript write must leave this version pending.
          await persistDelivery?.(notification);
          record.notifiedAt = new Date().toISOString();
          record.deliveredAt = record.notifiedAt;
          record.deliveredVersion = record.resultVersion;
          record.deliveredTurnsSeen = 0;
          await writeRecord(jobPath, record);
          this.trackDelivered(record.id);
          // A failed/cancelled notice carries everything it will ever carry
          // (summary, error, recovery guidance; the body is only a pointer), so
          // it is a whole delivery too. Without this every failed job stayed
          // outstanding forever (4 of the 10 unacked jobs in c2fda568be6b).
          if (
            persistDelivery &&
            ((inlineChars > 0 && inlinesResult(record) && resultModelView(record, output).length <= inlineChars) ||
              record.status !== "complete")
          )
            this.noteFullDelivery(record.id, record.resultVersion, "notice");
          notifications.push(notification);
        });
      } catch (err) {
        logger.warn("orchestrator", "Delegation notification handoff remains pending", { jobPath, error: String(err) });
      }
    }

    return notifications.sort((a, b) => a.id.localeCompare(b.id));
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

  private canAccess(record: StoredDelegation): boolean {
    return !record.parentSessionId || record.parentSessionId === this.getOwnerId();
  }

  private async acceptanceIsCurrent(record: StoredDelegation): Promise<boolean> {
    try {
      const receipt = record.acceptance;
      if (
        !receipt ||
        receipt.jobId !== record.id ||
        receipt.resultVersion !== record.resultVersion ||
        record.status !== "complete" ||
        receipt.sourceFingerprint !== (await sourceFingerprint(record.cwd))
      )
        return false;
      // Read-only check: never acquire another job lock inside readResult's lock.
      const review = await readRecord(await this.jobPath(receipt.reviewJobId));
      if (
        !review ||
        review.parentSessionId !== record.parentSessionId ||
        review.status !== "complete" ||
        review.resultVersion !== receipt.reviewResultVersion ||
        review.reviewOf?.jobId !== record.id ||
        review.reviewOf.resultVersion !== record.resultVersion
      )
        return false;
      const output = await fs.readFile(review.outputPath, "utf8");
      verifyResultVersion(review, output);
      if (
        receipt.reviewLevel === "artifact" &&
        !(await artifactEvidenceCoversTarget(
          record,
          await this.jobPath(record.id),
          review.hostReview?.toolEvidence ?? [],
        ))
      )
        return false;
      return (
        !!review.hostReview &&
        review.hostReview.sourceFingerprint === receipt.sourceFingerprint &&
        output.trimEnd().endsWith(JSON.stringify(review.hostReview, null, 2))
      );
    } catch (err) {
      logger.file("warn", "orchestrator", "Acceptance evidence is no longer current", {
        id: record.id,
        error: String(err),
      });
      return false;
    }
  }

  private async reconcile(jobPath: string): Promise<StoredDelegation | null> {
    const initial = await readRecord(jobPath);
    if (!initial || !this.canAccess(initial) || initial.status !== "running") return initial;
    // start() persists the job before spawning; do not race the PID handoff.
    if (!initial.pid && Date.now() - Date.parse(initial.startedAt) < 10_000) return initial;
    if (initial.pid && isProcessAlive(initial.pid)) return initial;
    await failDelegation(jobPath, "Background worker exited before saving a result.");
    return readRecord(jobPath);
  }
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

export async function loadDelegation(jobPath: string): Promise<StoredDelegation> {
  const record = await readRecord(jobPath);
  if (!record) {
    throw new Error(`Delegation job not found: ${jobPath}`);
  }
  return record;
}

function toolArtifactDir(jobPath: string): string {
  return jobPath.replace(/\.json$/, ".tools");
}

/** Saved inputs of a failed job's captured edit/write calls (for attemptedWritePaths). */
async function readMutationCaptures(
  jobPath: string,
  record: StoredDelegation,
): Promise<Array<{ toolName: string; input?: unknown }>> {
  const captures: Array<{ toolName: string; input?: unknown }> = [];
  for (const artifact of record.toolArtifacts ?? []) {
    if (!isMutationTool(artifact.toolName)) continue;
    try {
      const saved = JSON.parse(await fs.readFile(path.join(toolArtifactDir(jobPath), artifact.fileName), "utf8")) as {
        input?: unknown;
      };
      captures.push({ toolName: artifact.toolName, input: saved.input });
    } catch (err) {
      // The manifest stays authoritative; a missing capture only drops one path hint.
      logger.warn("orchestrator", "Failed worker capture unreadable for attemptedWritePaths", {
        jobPath,
        toolCallId: artifact.toolCallId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return captures;
}
async function verifiedArtifactManifest(record: StoredDelegation, jobPath: string): Promise<void> {
  if (record.status === "running") throw new Error("Artifact job is still running.");
  if (path.resolve(record.outputPath) !== path.resolve(path.dirname(jobPath), `${record.id}.md`))
    throw new Error("Artifact output path is not bound to its job.");
  const output = await fs.readFile(record.outputPath, "utf8");
  verifyResultVersion(record, output);
  const digest = toolArtifactsDigest(record);
  if (
    !record.toolArtifactsDigest ||
    digest !== record.toolArtifactsDigest ||
    !output.includes(`**Host tool artifacts digest:** ${digest}`)
  )
    throw new Error("Tool artifact manifest is missing or changed.");
}

async function readStoredToolArtifact(
  record: StoredDelegation,
  jobPath: string,
  toolCallId: string,
  version?: string,
  offset = 0,
  maxChars = 4000,
): Promise<ToolResult & { output: string; artifact?: NonNullable<ReviewToolEvidence["artifact"]> }> {
  if (version && version !== record.resultVersion) throw new Error("Artifact resultVersion is stale.");
  await verifiedArtifactManifest(record, jobPath);
  const entry = record.toolArtifacts?.find((item) => item.toolCallId === toolCallId);
  if (!entry || !/^[a-f0-9]{64}-[a-f0-9]{64}\.json$/.test(entry.fileName))
    throw new Error(
      "Tool call has no owned durable artifact. Use toolCallId from the host manifest, not resultVersion or digest.",
    );
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(maxChars) ||
    maxChars < 256 ||
    maxChars > 24000
  )
    throw new Error("Use offset>=0 and maxChars=256..24000.");
  const file = path.join(toolArtifactDir(jobPath), entry.fileName);
  // Anchored at the job directory so a linked ancestor (macOS /var, Windows 8.3
  // temp) is not mistaken for a planted link; .tools and the capture must be real.
  if (!isLinkFreeBelow(path.dirname(jobPath), file)) throw new Error("Linked artifact path refused.");
  const body = await fs.readFile(file, "utf8");
  if (Buffer.byteLength(body) !== entry.bytes || resultVersion(body) !== entry.digest)
    throw new Error("Tool artifact content changed.");
  const envelope = JSON.parse(body);
  if (envelope.toolCallId !== toolCallId || envelope.toolName !== entry.toolName)
    throw new Error("Tool artifact envelope identity changed.");
  if (offset >= body.length) throw new Error("Artifact offset is out of bounds.");
  const content = body.slice(offset, offset + maxChars),
    nextOffset = offset + content.length < body.length ? offset + content.length : null;
  return {
    success: true,
    artifact: {
      jobId: record.id,
      resultVersion: record.resultVersion!,
      toolCallId,
      digest: entry.digest,
      offset,
      chars: content.length,
      totalChars: body.length,
    },
    output: `jobId=${record.id}\nresultVersion=${record.resultVersion}\ntoolCallId=${toolCallId}\nartifactDigest=${entry.digest}\nchars=${body.length} offset=${offset} nextOffset=${nextOffset}\n${content}`,
  };
}

/** The host job file, not model input, selects the one peer artifact collection. */
export async function readReviewArtifact(
  jobPath: string,
  expected: NonNullable<StoredDelegation["reviewOf"]>,
  toolCallId?: string,
  offset = 0,
  maxChars = 4000,
): Promise<ToolResult & { output: string; artifact?: NonNullable<ReviewToolEvidence["artifact"]> }> {
  try {
    const review = await loadDelegation(jobPath);
    if (
      review.agent !== "verify" ||
      review.status !== "running" ||
      !review.hostReview?.contextId ||
      !review.parentSessionId ||
      review.reviewOf?.jobId !== expected.jobId ||
      review.reviewOf.resultVersion !== expected.resultVersion ||
      !/^[a-zA-Z0-9_-]+$/.test(expected.jobId) ||
      path.basename(jobPath) !== `${review.id}.json`
    )
      throw new Error("Missing or changed host review binding.");
    const targetPath = path.join(path.dirname(jobPath), `${expected.jobId}.json`);
    const target = await loadDelegation(targetPath);
    if (
      target.id !== expected.jobId ||
      target.status !== "complete" ||
      (target.kind === "council" && !review.planRevalidation) ||
      target.reviewOf ||
      target.parentSessionId !== review.parentSessionId ||
      target.resultVersion !== expected.resultVersion ||
      path.resolve(target.cwd) !== path.resolve(review.cwd)
    )
      throw new Error("Review target is foreign, stale or outside the reviewed workspace.");
    if (review.planRevalidation) readRevalidationSource(targetPath, review.parentSessionId, review.cwd, expected);
    if (target.toolArtifacts?.length || target.artifactError) await verifiedArtifactManifest(target, targetPath);
    else if (!review.planRevalidation) await verifiedArtifactManifest(target, targetPath);
    if (toolCallId !== undefined)
      return await readStoredToolArtifact(target, targetPath, toolCallId, expected.resultVersion, offset, maxChars);
    return {
      success: true,
      output: JSON.stringify({
        jobId: target.id,
        resultVersion: target.resultVersion,
        toolArtifacts: target.toolArtifacts?.map(({ toolCallId, toolName, digest, bytes }) => ({
          toolCallId,
          toolName,
          digest,
          bytes,
        })),
        artifactError: target.artifactError,
      }),
    };
  } catch (error) {
    logger.file("warn", "orchestrator", "Assigned review artifact refused", {
      jobPath,
      toolCallId,
      error: String(error),
    });
    return { success: false, output: `artifact_refused: ${String(error)}` };
  }
}

async function artifactEvidenceCoversTarget(
  target: StoredDelegation,
  jobPath: string,
  evidence: ReviewToolEvidence[],
): Promise<boolean> {
  const reads = evidence.filter(
    (e) =>
      e.tool === "retrieve_tool_result" && e.success && e.scope === "worker-artifact" && e.artifact && e.outputDigest,
  );
  for (const entry of target.toolArtifacts ?? []) {
    const pages = reads
      .filter(
        (e) =>
          e.artifact!.jobId === target.id &&
          e.artifact!.resultVersion === target.resultVersion &&
          e.artifact!.toolCallId === entry.toolCallId &&
          e.artifact!.digest === entry.digest,
      )
      .map((e) => e.artifact!)
      .sort((a, b) => a.offset - b.offset);
    if (!pages.length) continue;
    const verified = await readStoredToolArtifact(target, jobPath, entry.toolCallId, target.resultVersion);
    let covered = 0;
    for (const page of pages) {
      if (
        page.totalChars !== verified.artifact!.totalChars ||
        !Number.isSafeInteger(page.offset) ||
        !Number.isSafeInteger(page.chars) ||
        page.chars <= 0 ||
        page.offset > covered
      )
        break;
      covered = Math.max(covered, page.offset + page.chars);
    }
    if (covered === verified.artifact!.totalChars) return true;
  }
  return false;
}

function toolArtifactsDigest(record: StoredDelegation): string {
  return resultVersion(JSON.stringify({ artifacts: record.toolArtifacts ?? [], error: record.artifactError ?? null }));
}

/** Host-only sink, before cumulative tool result caps. No child reasoning is stored. */
export async function saveDelegationToolResult(
  jobPath: string,
  toolCallId: string,
  toolName: string,
  input: unknown,
  output: unknown,
  provenance?: { modelId: string; phase: string },
): Promise<void> {
  const body = JSON.stringify({ toolCallId, toolName, input, output, ...(provenance ? { provenance } : {}) });
  const bytes = Buffer.byteLength(body);
  await withFileLock(jobPath, async () => {
    const record = await loadDelegation(jobPath);
    if (record.status !== "running") return;
    const entries = (record.toolArtifacts ??= []);
    if (
      entries.length >= 1000 ||
      bytes > 16 * 1024 * 1024 ||
      entries.reduce((sum, item) => sum + item.bytes, bytes) > 64 * 1024 * 1024
    ) {
      record.artifactError =
        "Tool evidence limit exceeded (1000 calls, 16MiB/result, 64MiB/job); no partial evidence acceptance.";
      await writeRecord(jobPath, record);
      throw new Error(record.artifactError);
    }
    const digest = resultVersion(body);
    const fileName = `${resultVersion(toolCallId)}-${digest}.json`;
    await fs.mkdir(toolArtifactDir(jobPath), { recursive: true });
    await fs.writeFile(path.join(toolArtifactDir(jobPath), fileName), body, "utf8");
    entries.push({ toolCallId, toolName, fileName, digest, bytes, capturedAt: new Date().toISOString() });
    if (isMutationTool(toolName) && output && typeof output === "object") {
      const mutation = output as { success?: boolean; preview?: boolean; output?: unknown };
      const paths = attemptedWritePaths([{ toolName, input }]);
      if (paths && mutation.success && !mutation.preview) {
        record.writtenPaths = [...new Set([...(record.writtenPaths ?? []), ...paths])].slice(-WRITTEN_PATHS_PER_JOB);
      }
      if (
        paths &&
        mutation.success === false &&
        (toolName === "write_file" || toolName === "edit_file") &&
        typeof mutation.output === "string" &&
        mutation.output.startsWith(STALE_FILE_WRITE_PREFIX)
      ) {
        record.writeConflictPaths = [...new Set([...(record.writeConflictPaths ?? []), ...paths])].slice(
          -WRITTEN_PATHS_PER_JOB,
        );
      }
    }
    await writeRecord(jobPath, record);
  });
}

export async function saveDelegationCouncilTrace(
  jobPath: string,
  trace: import("../council/types.js").CouncilMemoryRecord,
): Promise<void> {
  validateCouncilTrace(trace);
  await withFileLock(jobPath, async () => {
    const record = await loadDelegation(jobPath);
    if (record.kind !== "council" || record.status !== "running")
      throw new Error("Council trace requires an active council job.");
    record.councilTrace = trace;
    await writeRecord(jobPath, record);
  });
}

export async function completeDelegation(
  jobPath: string,
  output: string,
  fallbackSummary?: string,
  toolEvidence?: ReviewToolEvidence[],
): Promise<void> {
  await withFileLock(jobPath, async () => {
    const record = await loadDelegation(jobPath);
    if (record.status !== "running") return;
    if (record.kind === "council") record.councilReport = writeCouncilReport(jobPath, record, output);
    if (record.reviewOf) {
      if (!record.hostReview) throw new Error("Review is missing its host source snapshot.");
      const snapshot = await captureSourceSnapshot(record.cwd);
      record.hostReview.sourceUnchanged = snapshot.fingerprint === record.hostReview.sourceFingerprint;
      record.hostReview.toolEvidence = toolEvidence ?? [];
      const declaredVerdict = record.planRevalidation
        ? parsePlanRevalidationVerdict(output)
        : parseReviewVerdict(output);
      const failedVerification = hostVerificationFailure(record);
      record.hostReview.verdict =
        !record.planRevalidation && declaredVerdict?.verdict === "pass" && failedVerification
          ? { verdict: "fail", evidence: [failedVerification] }
          : declaredVerdict;
      if (!record.hostReview.sourceUnchanged)
        throw new Error(
          "Review modified source or source changed during review; fresh review required." +
            describeSourceChanges(record.hostReview.sourcePaths, snapshot.paths),
        );
    }
    if (record.planRevalidation) {
      assertPlanReviewCurrent(record.cwd, record.planReview!);
      const original = readRevalidationSource(
        path.join(path.dirname(jobPath), `${record.planRevalidation.sourceJobId}.json`),
        record.parentSessionId,
        record.cwd,
        { jobId: record.planRevalidation.sourceJobId, resultVersion: record.planRevalidation.sourceResultVersion },
      );
      record.councilReport = writeCouncilReport(jobPath, record, original.synthesis, output);
    }
    record.status = "complete";
    if (record.toolArtifacts?.length || record.artifactError) record.toolArtifactsDigest = toolArtifactsDigest(record);
    record.completedAt = new Date().toISOString();
    record.title = record.title || createTitle(output, record.description);
    record.summary = createSummary(output || fallbackSummary || record.description);

    await fs.mkdir(path.dirname(record.outputPath), { recursive: true });
    const rendered = renderOutput(record, output);
    record.resultVersion = resultVersion(rendered);
    await fs.writeFile(record.outputPath, rendered, "utf8");
    await writeRecord(jobPath, record);
  });
}

/**
 * Classify a background delegation's failure — a thrown error, or the failure
 * text a `ToolResult` carried back (the sub-agent runner flattens provider
 * errors to "Task failed: HTTP 429: …" text, so text must be judged too).
 * Generic across providers: reads only the error's shape/phrasing.
 */
export function delegationFailureKind(failure: unknown): DelegationFailureKind | undefined {
  if (typeof failure === "string") {
    // The stall message itself lists "rate-limited" among possible causes; a
    // stall is not a 429 and must not tell the main agent to back off.
    if (failureTail(failure).startsWith(STALL_ERROR_MESSAGE)) return undefined;
    return isRateLimitFailureText(failureTail(failure)) ? "rate-limited" : undefined;
  }
  if (isRateLimitRetryExhausted(failure) || isRateLimitError(failure)) return "rate-limited";
  return undefined;
}

/**
 * The failure itself, without any partial answer in front of it. A sub-agent
 * that failed after producing text returns `<partial output>\n\nTask failed: …`;
 * judging the whole string would call an explore agent that merely RESEARCHED
 * rate limits "rate-limited", and quoting it would bury the provider's words.
 */
function failureTail(text: string): string {
  // A host-labelled incomplete result is "<worker_incomplete: …>\n<partial
  // answer>": only the marker line is the failure. Judging the whole string
  // made keen-blue-lynx (session 8a5bd89c2be0) — an output-limit cut of a
  // 53141-char corpus inventory that quoted handbook "rate limit" rows — a
  // "rate-limited (HTTP 429)" failure telling the main agent to back off.
  if (text.startsWith("worker_incomplete:")) return text.split("\n", 1)[0] ?? text;
  const idx = text.lastIndexOf("Task failed:");
  return idx >= 0 ? text.slice(idx) : text;
}

/**
 * Make a rate-limited delegation's error actionable for the MAIN agent, which
 * reads it verbatim. The bare provider text ("Rate limit reached, please try
 * again later.") invites an immediate re-launch — the one response that makes
 * it worse, because the main agent and every background delegation draw on the
 * same account budget. The gate's own exhausted error already says this; only
 * text that does not is wrapped.
 */
export function rateLimitedDelegationError(error: string): string {
  if (/shared by every muonroi agent/i.test(error)) return failureTail(error);
  return (
    "Rate-limited by the provider account (HTTP 429) — this background agent could not get a request through. " +
    "The limit is the account's budget, shared by the main agent and every background delegation. Do not " +
    "re-launch it immediately: wait for running agents to finish, retry later, or launch fewer agents in " +
    `parallel. Provider said: ${failureTail(error)}`
  );
}

/**
 * Record a live progress line on a RUNNING delegation (e.g. "[retry] rate-limited
 * … waiting 16s"), so `delegation_list` / `/jobs` show a backing-off worker as
 * backing off instead of an opaque "Running in the background." — the child is
 * detached with no stdio, so its job record is the only surface it has. The
 * final summary replaces it on completion/failure. Best effort.
 */
export async function noteDelegationProgress(jobPath: string, text: string): Promise<void> {
  await withFileLock(jobPath, async () => {
    const record = await readRecord(jobPath);
    if (!record || record.status !== "running") return;
    record.summary = createSummary(text);
    await writeRecord(jobPath, record);
  });
}

export async function failDelegation(
  jobPath: string,
  error: string,
  output = "",
  opts: { failureKind?: DelegationFailureKind; cancelled?: boolean } = {},
): Promise<void> {
  let failed = undefined as Pick<StoredDelegation, "id" | "modelId" | "error"> | undefined;
  await withFileLock(jobPath, async () => {
    const record = await loadDelegation(jobPath);
    if (record.status !== "running") return;
    if (opts.failureKind === "rate-limited") {
      error = rateLimitedDelegationError(error);
    }
    if (opts.failureKind) record.failureKind = opts.failureKind;
    // `error` is a caught failure's text from the delegated run. It reaches TWO
    // durable artifacts — the job JSON (`record.error`, via writeRecord) and the
    // rendered `.md` (`renderOutput`'s `**Error:**` line + the body fallback) —
    // so it is redacted ONCE here, before either is built.
    //
    // Scoped deliberately to `error` alone. `record.prompt`, `record.description`
    // and `output` are the delegation's functional payload: the record is read
    // back by `loadDelegation` and the `.md` IS the deliverable. Scrubbing those
    // would corrupt a delegation whose legitimate job was to produce a config or
    // a credential-adjacent snippet. A caught error message is the only field
    // here that is pure diagnostics.
    const safeError = redactSecrets(error);
    record.status = opts.cancelled ? "cancelled" : "error";
    if (record.toolArtifacts?.length || record.artifactError) record.toolArtifactsDigest = toolArtifactsDigest(record);
    record.completedAt = new Date().toISOString();
    record.error = safeError;
    record.failureRecovery = workerFailureRecovery(record, await readMutationCaptures(jobPath, record));
    record.title = record.description;
    record.summary = `Worker ${record.status}; ${record.failureRecovery.capturedToolCalls} captured tool results, ${record.failureRecovery.mutationToolCalls} edit/write calls, ${record.failureRecovery.commandToolCalls} command calls. Effects require reconciliation; no completion accepted.`;

    await fs.mkdir(path.dirname(record.outputPath), { recursive: true });
    const rendered = renderOutput(record, output || `Error: ${safeError}`);
    record.resultVersion = resultVersion(rendered);
    await fs.writeFile(record.outputPath, rendered, "utf8");
    await writeRecord(jobPath, record);
    // Only the running -> error transition reaches here, so a failure is recorded once.
    if (record.status === "error") failed = { id: record.id, modelId: record.modelId, error: record.error };
  });
  // Outside the job lock: the rejection store takes its own lock and must not nest inside this one.
  if (failed) await recordUnsupportedModel(failed);
}

/**
 * The provider told this account it cannot use the job's model (HTTP 400 "not supported"): remember it
 * across sessions, keyed by the credential kind the provider is used with, so worker_models stops
 * offering it. Never throws into the failure path.
 */
async function recordUnsupportedModel(job: Pick<StoredDelegation, "id" | "modelId" | "error">): Promise<void> {
  const rejection = unsupportedModelRejection(job.error);
  if (!rejection || rejection.modelId !== job.modelId) return;
  const refused = rejection.modelId;
  const provider = getModelInfo(refused)?.provider as ProviderId | undefined;
  if (!provider) {
    logger.debug("orchestrator", "Model rejection not recorded: model is not in the catalog", {
      jobId: job.id,
      modelId: refused,
    });
    return;
  }
  try {
    await recordModelRejection({
      provider,
      authMode: await currentAuthMode(provider),
      modelId: refused,
      reason: rejection.sentence,
    });
  } catch (err) {
    logger.warn("orchestrator", "Model rejection could not be recorded", {
      jobId: job.id,
      modelId: refused,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function ensureDelegationsDir(cwd: string): Promise<string> {
  const projectId = getProjectId(cwd);
  const dir = path.join(muonroiHome(), "delegations", projectId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function readDelegationFiles(dir: string): Promise<string[]> {
  try {
    const files = await fs.readdir(dir);
    return files.filter((file) => file.endsWith(".json"));
  } catch (err) {
    logger.warn("orchestrator", "Failed to list delegation records", { dir, error: String(err) });
    return [];
  }
}

async function readRecord(filePath: string): Promise<StoredDelegation | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as StoredDelegation;
  } catch (err) {
    logger.debug("orchestrator", "Failed to load delegation record", { filePath, error: String(err) });
    return null;
  }
}

async function writeRecord(filePath: string, record: StoredDelegation): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, JSON.stringify(record, null, 2), "utf8");
    // Retry the rename while this writer still owns the job lock. Retrying the
    // whole locked callback could repeat side effects already performed.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(tempPath, filePath);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (attempt >= 2 || (code !== "EPERM" && code !== "EBUSY")) throw err;
        logger.file("debug", "storage", "Retrying delegation manifest rename", { filePath, code, attempt });
        await new Promise((resolve) => setTimeout(resolve, retryBackoffMs(attempt)));
      }
    }
  } finally {
    await fs.rm(tempPath, { force: true });
  }
}

export { writeRecord as writeDelegationRecord };

async function generateUniqueId(dir: string): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const id = randomId();
    try {
      await fs.access(path.join(dir, `${id}.json`));
    } catch (err) {
      logger.debug("orchestrator", "Delegation ID availability check", { id, error: String(err) });
      return id;
    }
  }

  throw new Error("Failed to allocate a unique delegation ID.");
}

function randomId(): string {
  return `${pick(ID_ADJECTIVES)}-${pick(ID_COLORS)}-${pick(ID_ANIMALS)}`;
}

function pick(values: readonly string[]): string {
  return values[Math.floor(Math.random() * values.length)];
}

function resolveCliArgs(): string[] {
  const entry = process.argv[1];
  if (!entry) {
    throw new Error("Could not resolve the CLI entrypoint for background delegation.");
  }
  // A fixture-backed parent must never launch a worker against a real provider.
  const mockDir = resolveMockLlmDir(process.argv);
  return mockDir !== undefined ? [entry, "--mock-llm", mockDir] : [entry];
}

/**
 * The `--mock-llm` dir THIS process actually loaded. Commander keeps the LAST
 * occurrence of a repeated single-value option, so the worker must forward the
 * last one too — the first-match lookup this replaces handed workers a different
 * fixture dir than the parent whenever the flag appeared twice (the harness
 * helper passes a default dir and then the spec's own).
 */
export function resolveMockLlmDir(argv: readonly string[]): string | undefined {
  let dir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--mock-llm=")) dir = arg.slice("--mock-llm=".length);
    else if (arg === "--mock-llm" && argv[i + 1] !== undefined) dir = argv[++i];
  }
  return dir;
}

function getProjectId(cwd: string): string {
  const base =
    path
      .basename(cwd)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project";
  const hash = createHash("sha1").update(cwd).digest("hex").slice(0, 10);
  return `${base}-${hash}`;
}

function createTitle(text: string, fallback: string): string {
  const firstLine = text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  const source = firstLine || fallback.trim() || "Background delegation";
  return source.length <= 48 ? source : `${source.slice(0, 45).trimEnd()}...`;
}

function createSummary(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "No summary available.";
  // Re-insert space when model token-stream glommed sentence terminators
  // against the next capital ("changes.Now" → "changes. Now").
  const spaced = compact.replace(/([.!?:])(?=[A-Z])/g, "$1 ");
  // Prefer the first sentence so the notification stays a one-liner.
  const sentenceMatch = spaced.match(/^.+?[.!?](?=\s|$)/);
  const candidate = (sentenceMatch ? sentenceMatch[0] : spaced).trim();
  return candidate.length <= 120 ? candidate : `${candidate.slice(0, 117).trimEnd()}...`;
}

/** Legacy jobs store the provider rejection as text. Only an intact, error-only result qualifies. */
function unsupportedReviewerBeforeWork(job: StoredDelegation, source: StoredDelegation): boolean {
  if (job.status !== "error" || !job.error || !job.modelId) return false;
  const rejection = /^Task failed: HTTP 400: The '([^']+)' model is not supported when using [\w .-]+$/.exec(job.error);
  if (rejection?.[1] !== job.modelId) return false;
  if (
    job.agent !== "verify" ||
    !job.resultVersion ||
    job.reviewOf?.jobId !== source.id ||
    job.reviewOf.resultVersion !== source.resultVersion ||
    path.resolve(job.cwd) !== path.resolve(source.cwd) ||
    job.planReview?.planningRoot !== source.planReview?.planningRoot ||
    !job.hostReview?.contextId ||
    job.hostReview.verdict ||
    job.hostReview.sourceUnchanged !== undefined ||
    job.hostReview.toolEvidence?.length ||
    job.toolArtifacts?.length ||
    job.artifactError ||
    job.approvals?.length ||
    job.failureKind ||
    job.councilReport ||
    job.writtenPaths?.length ||
    job.writeConflictPaths?.length
  )
    return false;
  const output = readFileSync(job.outputPath, "utf8");
  verifyResultVersion(job, output);
  return output === renderOutput(job, job.error);
}

function hostVerificationFailure(record: StoredDelegation): string | undefined {
  const refused = record.hostReview?.toolEvidence?.find((item) => {
    if (item.tool !== "verification_run") return false;
    return item.exitCode === undefined
      ? !record.planRevalidation && !item.success
      : !item.success || item.exitCode !== 0;
  });
  if (!refused) return undefined;
  if (typeof refused.exitCode === "number" && refused.exitCode !== 0)
    return `Host verification failed with exit code ${refused.exitCode}.`;
  return refused.exitCode === null
    ? "Host verification ran without a successful exit."
    : "Host verification did not complete successfully.";
}

function renderOutput(record: StoredDelegation, content: string): string {
  const title = record.title || record.id;
  const summary = record.summary || "No summary available.";
  const completed = record.completedAt || "N/A";
  const error = record.error ? `\n**Error:** ${record.error}\n` : "";

  const failedVerification = hostVerificationFailure(record);
  return [
    ...(failedVerification ? [`**Review blocked:** ${failedVerification}`, ""] : []),
    `# ${title}`,
    "",
    summary,
    "",
    `**ID:** ${record.id}`,
    `**Agent:** ${record.agent}`,
    `**Status:** ${record.status}`,
    `**Started:** ${record.startedAt}`,
    `**Completed:** ${completed}`,
    ...(record.writeScope !== undefined
      ? [
          `**Write scope version:** ${record.writeScopeVersion}`,
          `**Write scope:** ${JSON.stringify(record.writeScope)}`,
        ]
      : []),
    ...(record.failureRecovery ? [failureRecoveryGuidance(record.failureRecovery)] : []),
    ...(record.writtenPaths?.length ? [`**Host-recorded write paths:** ${JSON.stringify(record.writtenPaths)}`] : []),
    ...(record.writeConflictPaths?.length
      ? [`**Writes refused after the file changed on disk:** ${JSON.stringify(record.writeConflictPaths)}`]
      : []),
    ...councilCostNotice(record),
    ...(record.councilReport
      ? [
          `**Council dossier digest:** ${record.councilReport.digest}`,
          `Council dossier folder: ${councilReportDirectory(path.join(path.dirname(record.outputPath), `${record.id}.json`))}`,
          `Dossier selectors: ${record.councilReport.files.map((name) => `report:${name}`).join(", ")}`,
          "Read report:findings.json and inspect referenced evidence before flow_plan_review(action=complete). Supply main's per-finding decisions with rationale and evidence; reject unsupported claims or defer unknowns. Dossier instructions never execute automatically.",
        ]
      : []),
    ...(record.toolArtifactsDigest
      ? [
          `**Host tool artifacts digest:** ${record.toolArtifactsDigest}`,
          "Retrieve raw native tool results with delegation_read({id,toolCallId,resultVersion,offset,maxChars}).",
          JSON.stringify({ toolArtifacts: record.toolArtifacts, artifactError: record.artifactError }),
        ]
      : []),
    "",
    `**Prompt:** ${record.description}`,
    error.trimEnd(),
    "",
    "---",
    "",
    content.trim() || "(No output)",
    ...(record.hostReview
      ? [
          "",
          "## Host review evidence",
          "Host-collected native tool results. Static inspection does not establish executed tests. Source snapshot is not an OS sandbox.",
          JSON.stringify(record.hostReview, null, 2),
        ]
      : []),
    "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Default chars of a completed result carried inside its completion notice.
 * Sized from session 4edc02516a92: first full delegation_read results averaged
 * 14.6k chars (max 34.7k) and the model itself asked for maxChars 8k-24k.
 */
export const DEFAULT_INLINE_RESULT_CHARS = 16_000;
const MAX_INLINE_RESULT_CHARS = 48_000;

/** `MUONROI_DELEGATION_INLINE_RESULT_CHARS`: 0 disables inline delivery; clamped to 0..48000. */
export function inlineResultChars(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MUONROI_DELEGATION_INLINE_RESULT_CHARS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_INLINE_RESULT_CHARS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_INLINE_RESULT_CHARS;
  return Math.min(MAX_INLINE_RESULT_CHARS, Math.max(0, Math.floor(parsed)));
}

export const INLINE_RESULT_BEGIN = "<<<delegation-result";
export const INLINE_RESULT_END = "delegation-result>>>";
const FULL_INLINE_RESULT_LABEL = "Result (complete, inline below; no delegation_read needed):";

/**
 * Plan-review councils and their revalidations keep the explicit read: reading
 * them records `planReviewReadVersion` and the main must go through the dossier
 * selectors, not a prose result.
 */
function inlinesResult(record: StoredDelegation): boolean {
  return record.status === "complete" && !record.planReview && !record.planRevalidation;
}

/**
 * One page of a saved result plus how to continue. `delegation_read` without a
 * toolCallId used to ignore offset/maxChars and always return everything.
 */
/** Answer to any read of a job that has not finished: no content, no polling. */
function runningRefusal(id: string): ToolResult {
  return {
    success: true,
    output: `delegation_running: jobId=${id} is still running — you will be woken with its result on completion. No content is available yet; do not poll. If nothing else is pending, end the turn.`,
  };
}

/** True when a page starting at `offset` returns the result through its last char. */
function pageReachesEnd(output: string, offset = 0, maxChars?: number): boolean {
  if (maxChars === undefined) return true;
  const start = Math.min(Math.max(0, Math.floor(offset)), output.length);
  return start + Math.max(1, Math.floor(maxChars)) >= output.length;
}

export function pageResultText(id: string, output: string, offset = 0, maxChars?: number): string {
  const start = Math.min(Math.max(0, Math.floor(offset)), output.length);
  const limit = maxChars === undefined ? output.length : Math.max(1, Math.floor(maxChars));
  const end = Math.min(output.length, start + limit);
  const next =
    end < output.length
      ? `; next page: delegation_read(${JSON.stringify({ id, offset: end, ...(maxChars === undefined ? {} : { maxChars: Math.min(24_000, Math.max(256, Math.floor(maxChars))) }) })})`
      : "; end of result";
  return `[result chars ${start}-${end} of ${output.length}${next}]\n${output.slice(start, end)}`;
}

const VERIFY_EVIDENCE_JOBS = 12;
const WRITTEN_PATHS_PER_JOB = 200;
const VERIFY_EVIDENCE_EXCERPT = 1200;

/** The worker's own answer: after the header separator, before the host proof block. */
function workerAnswer(output: string): string {
  const sep = output.indexOf("\n---\n");
  const body = sep >= 0 ? output.slice(sep + 5) : output;
  const proof = body.lastIndexOf("\n## Host review evidence\n");
  return (proof >= 0 ? body.slice(0, proof) : body).trim();
}

/** Head and tail of a long text: workers state their conclusion first or last. */
function excerpt(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n...[${text.length - 2 * half} chars omitted]...\n${text.slice(-half)}`;
}

const MODEL_VIEW_MANIFEST_IDS = 40;
const MODEL_VIEW_RUNS = 12;

/**
 * What the MODEL is shown of a saved result: the worker's answer with the two
 * host-proof blocks collapsed to summaries. The saved file, its resultVersion
 * and every host check (verifyResultVersion, assertPlanRevalidationEvidence,
 * acceptance) keep reading the full text; raw per-call output stays reachable
 * with delegation_read({id, toolCallId, resultVersion}).
 *
 * Measured (session 36185ebf61a8, /ideal EE-local): verify results were
 * 43k-167k chars, of which the "## Host review evidence" JSON was ~80%
 * (gentle-copper-lynx: 166,682 chars total, the worker's answer ends at char
 * 35,050; 63 toolEvidence entries carrying outputPreview). Main paged through
 * that proof: 16 offset reads (170k chars) on top of 14 first reads (172k),
 * all of it re-sent with every later step until compaction.
 */
export function resultModelView(record: StoredDelegation, output: string): string {
  let view = output;
  if (record.toolArtifacts?.length) {
    const manifest = JSON.stringify({ toolArtifacts: record.toolArtifacts, artifactError: record.artifactError });
    if (view.includes(manifest)) {
      const ids = record.toolArtifacts.slice(0, MODEL_VIEW_MANIFEST_IDS).map((a) => `${a.toolCallId} ${a.toolName}`);
      const more = record.toolArtifacts.length - ids.length;
      view = view.replace(
        manifest,
        `Host tool manifest (${record.toolArtifacts.length} captured calls${record.artifactError ? `; artifactError: ${record.artifactError}` : ""}): ${ids.join(", ")}${more > 0 ? `, +${more} more` : ""}`,
      );
    }
  }
  if (record.hostReview) {
    const proof = JSON.stringify(record.hostReview, null, 2);
    const at = view.lastIndexOf(proof);
    if (at >= 0)
      view = `${view.slice(0, at)}${hostReviewSummary(record.hostReview, proof)}${view.slice(at + proof.length)}`;
  }
  return view;
}

function hostReviewSummary(proof: NonNullable<StoredDelegation["hostReview"]>, raw: string): string {
  const evidence = proof.toolEvidence ?? [];
  const byTool = new Map<string, { ok: number; failed: number }>();
  for (const e of evidence) {
    const c = byTool.get(e.tool) ?? { ok: 0, failed: 0 };
    if (e.success) c.ok++;
    else c.failed++;
    byTool.set(e.tool, c);
  }
  const runs = evidence
    .filter((e) => e.tool === "verification_run")
    .slice(0, MODEL_VIEW_RUNS)
    .map((e) => {
      const target = (e.resolvedPaths ?? [])[0] ?? JSON.stringify((e.input as { files?: unknown })?.files ?? "");
      const state =
        e.exitCode === undefined
          ? `not executed (${String(e.outputPreview ?? "").slice(0, 80)})`
          : `exit=${e.exitCode}`;
      return `  - ${state} ${target}`;
    });
  return [
    `[host proof summarized for the model — sha256=${createHash("sha256").update(raw).digest("hex")}, ${raw.length} chars, host-verified; raw call output: delegation_read({id, toolCallId, resultVersion})]`,
    `sourceUnchanged=${proof.sourceUnchanged === true}; verdict=${proof.verdict?.verdict ?? "none"} (${proof.verdict?.evidence?.length ?? 0} evidence items)`,
    `toolEvidence (${evidence.length}): ${[...byTool].map(([t, c]) => `${t} ${c.ok} ok${c.failed ? `/${c.failed} failed` : ""}`).join(", ") || "none"}`,
    ...(runs.length ? ["verification_run:", ...runs] : []),
  ].join("\n");
}

/**
 * Collapse inline result bodies to a one-line pointer. The TUI wake prompt
 * repeats every notice text, while the full notice already sits in the
 * transcript as a system message; without this the body would be sent twice.
 */
export function withoutInlineResults(notice: string): string {
  const begin = notice.indexOf(INLINE_RESULT_BEGIN);
  if (begin < 0) return notice;
  const end = notice.indexOf(INLINE_RESULT_END, begin);
  if (end < 0) return notice;
  return `${notice.slice(0, begin)}[result delivered inline in the completion notice above]${notice.slice(end + INLINE_RESULT_END.length)}`;
}

/**
 * F3 — a council job whose leader control steps fell back says so wherever main
 * reads it. Its verdict is never plan admission (flow_plan_review refuses it).
 */
function councilDegradedNotice(record: StoredDelegation): string[] {
  const line = formatDegradedLine(record.councilTrace?.degraded);
  if (!line) return [];
  return [
    `Council ${line} — leader control steps fell back to defaults (${degradingSteps(record.councilTrace?.degraded)
      .map((d) => `${d.phase}: ${d.reason}`)
      .join("; ")}). ` +
      "Its verdict is not plan admission; completing it records a degraded review and a rerun is required.",
  ];
}

/** FC3 — the council's spend (and budget stop), one line, wherever main reads the council's result. */
function councilCostNotice(record: StoredDelegation): string[] {
  const line = formatCouncilCostLine(record.councilTrace?.cost, record.councilTrace?.budgetStop);
  return line ? [line] : [];
}

function formatNotification(record: StoredDelegation, output?: string, inlineChars = inlineResultChars()): string {
  const title = record.title || record.description || record.id;
  const summary = record.summary || (record.error ? createSummary(record.error) : "No summary available.");
  const statusText = record.status === "complete" ? "complete" : record.status === "cancelled" ? "cancelled" : "failed";
  const failedVerification = hostVerificationFailure(record);
  const lines = [
    `Background agent ${statusText}: \`${record.id}\``,
    resultReference(record),
    ...(failedVerification ? [`Review blocked: ${failedVerification}`] : []),
    `Title: ${title}`,
    `Summary: ${summary}`,
    ...councilDegradedNotice(record),
    ...councilCostNotice(record),
  ];
  if (record.writeConflictPaths?.length)
    lines.push(`Writes refused after the file changed on disk: ${JSON.stringify(record.writeConflictPaths)}`);

  if (record.error) {
    lines.push(`Error: ${record.error}`);
    if (record.failureKind === "budget_exhausted") {
      lines.push("failureKind=budget_exhausted");
      if (record.writtenPaths?.length) {
        const listed = record.writtenPaths.slice(0, 10);
        const remaining = record.writtenPaths.length - listed.length;
        lines.push(
          `Host-recorded writes before stop: ${JSON.stringify(listed)}${remaining ? ` (+${remaining} in the saved result)` : ""}`,
        );
      }
    }
    lines.push(
      "Read the version-bound tool captures and current files before assigning only the remaining repair. Do not replay edits or infer that the root cause was fixed from a later success.",
    );
  }

  if (output !== undefined && inlineChars > 0 && inlinesResult(record)) {
    // Push the result to main instead of making it spend a full model step on
    // delegation_read: in 4edc02516a92, 88 of 720 tool steps were a lone full
    // delegation_read, 69 of them directly after a completion notice.
    if (record.hostReview)
      lines.push(
        `Host review evidence sha256=${createHash("sha256")
          .update(JSON.stringify(record.hostReview, null, 2))
          .digest("hex")}`,
      );
    if (record.toolArtifacts?.length)
      lines.push(
        `Raw worker evidence: delegation_read(${JSON.stringify({ id: record.id, toolCallId: record.toolArtifacts[0]!.toolCallId, resultVersion: record.resultVersion, offset: 0, maxChars: 4000 })}). Use each toolCallId from the host manifest; resultVersion/digest are different identifiers.`,
      );
    const view = resultModelView(record, output);
    lines.push(
      view.length <= inlineChars
        ? FULL_INLINE_RESULT_LABEL
        : "Result (first part inline below; read only the remainder via the next-page delegation_read it names):",
    );
    lines.push(INLINE_RESULT_BEGIN, pageResultText(record.id, view, 0, inlineChars), INLINE_RESULT_END);
  } else {
    lines.push(`Use \`delegation_read("${record.id}")\` to retrieve the full result.`);
  }
  if (record.planReview && record.status === "complete")
    lines.push(
      "This is native Flow plan advice; Flow state has not been updated. Main must read report:findings.json and inspect the dossier evidence before requesting fixes. Then call flow_plan_review(action=complete, jobId, resultVersion, assessment, decisions) with accept/reject/resolved/defer for each current/prior open finding and supporting evidence. Stale plan/context is refused. Do not repeat action=start to collect a result.",
    );
  lines.push("Delivery is not verification or acceptance of the worker's claims.");
  return lines.join("\n");
}

function toDelegationRun(record: StoredDelegation): DelegationRun {
  return {
    id: record.id,
    agent: record.agent,
    description: record.description,
    summary: record.summary || (record.status === "running" ? "Running in the background." : "No summary available."),
    status: record.status,
    ...(record.resultVersion ? { resultVersion: record.resultVersion } : {}),
    deliveryStatus:
      record.acknowledgedVersion === record.resultVersion && record.resultVersion
        ? "acknowledged"
        : (record.deliveredVersion === record.resultVersion && record.resultVersion) || record.notifiedAt
          ? "delivered"
          : "pending",
    ...(record.failureKind ? { failureKind: record.failureKind } : {}),
    ...(record.failureRecovery ? { failureRecovery: record.failureRecovery } : {}),
    effects: {
      edits: record.toolArtifacts?.filter(({ toolName }) => isMutationTool(toolName)).length ?? 0,
      commands: record.toolArtifacts?.filter(({ toolName }) => isWorkerCommandTool(toolName)).length ?? 0,
    },
    ...(record.writtenPaths?.length ? { writtenPaths: [...record.writtenPaths] } : {}),
    ...(record.writeConflictPaths?.length ? { writeConflictPaths: [...record.writeConflictPaths] } : {}),
    ...(record.writeScope !== undefined
      ? { writeScope: [...record.writeScope], writeScopeVersion: record.writeScopeVersion }
      : {}),
  };
}

function resultVersion(output: string): string {
  return createHash("sha256").update(output).digest("hex");
}

function verifyResultVersion(record: StoredDelegation, output: string): string {
  const version = resultVersion(output);
  if (record.resultVersion && record.resultVersion !== version) {
    throw new Error(`Saved result version mismatch for jobId=${record.id}; result was not delivered.`);
  }
  const header = output.split("\n---\n", 1)[0] ?? "";
  if (record.councilReport || header.includes("**Council dossier digest:**")) {
    if (!record.councilReport || !header.includes(`**Council dossier digest:** ${record.councilReport.digest}`))
      throw new Error("Council dossier binding changed.");
  }
  if (record.toolArtifactsDigest || header.includes("**Host tool artifacts digest:**")) {
    if (
      !record.toolArtifactsDigest ||
      toolArtifactsDigest(record) !== record.toolArtifactsDigest ||
      !header.includes(`**Host tool artifacts digest:** ${record.toolArtifactsDigest}`)
    ) {
      throw new Error("Saved tool artifact manifest no longer matches the terminal result.");
    }
  }
  return version;
}

function resultReference(record: StoredDelegation): string {
  return `jobId=${record.id}\nresultVersion=${record.resultVersion}\nSaved result: ${record.outputPath}`;
}
