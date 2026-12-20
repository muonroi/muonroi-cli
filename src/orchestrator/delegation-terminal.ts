/**
 * Terminal transitions of a delegation job record: complete (render + version the result, close
 * a review or revalidation proof), fail / cancel (redacted error, failure recovery, unsupported
 * model memory), live progress and council-trace notes on a running job, and the classification
 * of a failure (rate limits).
 */
import { promises as fs } from "fs";
import path from "path";
import { getModelInfo } from "../models/registry.js";
import { currentAuthMode, recordModelRejection } from "../providers/model-rejections.js";
import {
  isRateLimitError,
  isRateLimitFailureText,
  isRateLimitRetryExhausted,
} from "../providers/rate-limit-backoff.js";
import type { ProviderId } from "../providers/types.js";
import type { DelegationFailureKind } from "../types/index";
import type { ReviewToolEvidence } from "../types/index.js";
import { withFileLock } from "../utils/file-lock.js";
import { logger, redactSecrets } from "../utils/logger.js";
import { assertPlanReviewCurrent } from "../workflow/async-plan-review.js";
import { validateCouncilTrace, writeCouncilReport } from "./council-report.js";
import { readMutationCaptures } from "./delegation-artifacts.js";
import {
  createSummary,
  createTitle,
  hostVerificationFailure,
  renderOutput,
  resultVersion,
  toolArtifactsDigest,
} from "./delegation-result-render.js";
import { loadDelegation, readRecord, type StoredDelegation, writeRecord } from "./delegation-store.js";
import { unsupportedModelRejection } from "./orchestration-policy.js";
import { parsePlanRevalidationVerdict, readRevalidationSource } from "./plan-revalidation.js";
import { captureSourceSnapshot, describeSourceChanges, parseReviewVerdict } from "./review-evidence.js";
import { STALL_ERROR_MESSAGE } from "./stall-watchdog.js";
import { workerFailureRecovery } from "./worker-failure-recovery.js";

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
