/**
 * Spawning a delegation worker: dispatch validation (MCP grants, command capability, review
 * target, write scope), persisting the job record (under the write-dispatch lock for writers),
 * launching the detached child (`--background-task-file`, MUONROI_BACKGROUND_* env) and the
 * PID handoff, plus the CLI argv a worker is launched with.
 */
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { getModelInfo } from "../models/registry.js";
import { resolveGateCatalog } from "../tools/run-gate.js";
import { WorkerWriteScope } from "../tools/worker-write-scope.js";
import type { TaskRequest, ToolResult } from "../types/index";
import { BACKGROUND_WAIT_GUIDANCE, formatDelegationStarted } from "../utils/background-jobs.js";
import { withFileLock } from "../utils/file-lock.js";
import { workerLogEnvironment } from "../utils/log-context.js";
import { logger } from "../utils/logger.js";
import type { PlanReviewBinding } from "../workflow/async-plan-review.js";
import type { DelegationHost } from "./delegation-host.js";
import { verifyResultVersion } from "./delegation-result-render.js";
import {
  ensureDelegationsDir,
  generateUniqueId,
  loadDelegation,
  type StartDelegationOptions,
  type StoredDelegation,
  writeRecord,
} from "./delegation-store.js";
import { failDelegation } from "./delegation-terminal.js";
import { workerMcpGrantError } from "./orchestration-policy.js";
import { captureSourceSnapshot } from "./review-evidence.js";
import { WORKER_APPROVAL_LIMITS } from "./worker-approval.js";
import {
  findWriteOverlap,
  formatWriteOverlapRefusal,
  isWriteCapable,
  type WriterLike,
  workerCommandCapabilityError,
} from "./worker-dispatch-guard.js";

export async function spawnWorker(
  host: DelegationHost,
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
  const gateCwd = request.cwd ? path.resolve(host.getCwd(), request.cwd) : host.getCwd();
  const capabilityError = modelDispatch
    ? workerCommandCapabilityError(request, () => resolveGateCatalog(gateCwd))
    : undefined;
  if (capabilityError) return { success: false, output: capabilityError };
  if (process.env.MUONROI_BACKGROUND_CHILD === "1") {
    return { success: false, output: "Nested background delegations are disabled." };
  }

  let cwd = request.cwd ? path.resolve(host.getCwd(), request.cwd) : host.getCwd();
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
      if (!host.getOwnerId()) throw new Error("Review needs an owning main session; none is bound to this host.");
      const target = await host.getById(request.reviewOf.jobId);
      const targetProblem = !target
        ? `no delegation with id ${request.reviewOf.jobId}`
        : target.parentSessionId !== host.getOwnerId()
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
  const dir = await ensureDelegationsDir(host.getStorageCwd());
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
        host.approvalDigest() && kind !== "council"
          ? {
              digest: host.approvalDigest()!,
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
      parentSessionId: host.getOwnerId(),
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
        const overlap = findWriteOverlap(writer, await host.runningWriters());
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
