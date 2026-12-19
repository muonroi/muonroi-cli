/**
 * Delegation job store: the persisted job record schema and its atomic I/O — where a job file
 * lives (`<muonroiHome>/delegations/<base-hash10>/<id>.json`), how it is read, written
 * (temp + rename) and loaded, and how a fresh job id is allocated. No job lifecycle logic.
 */
import { createHash, randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { retryBackoffMs } from "../storage/atomic-io.js";
import type { WorkerWriteScopeBinding } from "../tools/worker-write-scope.js";
import type { DelegationFailureKind, DelegationStatus } from "../types/index";
import type { DelegationAcceptanceInput, ReviewToolEvidence, ReviewVerdict } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { muonroiHome } from "../utils/muonroi-home.js";
import type { SandboxMode, SandboxSettings } from "../utils/settings";
import type { PlanReviewBinding } from "../workflow/async-plan-review.js";
import type { CouncilReportReference } from "./council-report.js";
import type { DelegationMailbox } from "./delegation-mailbox.js";
import { DELEGATION_ID_WORDS } from "./internal-ids.js";
import type { WorkerApprovalController, WorkerApprovalRequest } from "./worker-approval.js";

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

export interface StartDelegationOptions {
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

export async function loadDelegation(jobPath: string): Promise<StoredDelegation> {
  const record = await readRecord(jobPath);
  if (!record) {
    throw new Error(`Delegation job not found: ${jobPath}`);
  }
  return record;
}

export async function ensureDelegationsDir(cwd: string): Promise<string> {
  const projectId = getProjectId(cwd);
  const dir = path.join(muonroiHome(), "delegations", projectId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function readDelegationFiles(dir: string): Promise<string[]> {
  try {
    const files = await fs.readdir(dir);
    return files.filter((file) => file.endsWith(".json"));
  } catch (err) {
    logger.warn("orchestrator", "Failed to list delegation records", { dir, error: String(err) });
    return [];
  }
}

export async function readRecord(filePath: string): Promise<StoredDelegation | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as StoredDelegation;
  } catch (err) {
    logger.debug("orchestrator", "Failed to load delegation record", { filePath, error: String(err) });
    return null;
  }
}

export async function writeRecord(filePath: string, record: StoredDelegation): Promise<void> {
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

export async function generateUniqueId(dir: string): Promise<string> {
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

function getProjectId(cwd: string): string {
  const base =
    path
      .basename(cwd)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project";
  const hash = createHash("sha1").update(cwd).digest("hex").slice(0, 10);
  return `${base}-${hash}`;
}
