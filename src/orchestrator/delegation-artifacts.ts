/**
 * Durable per-tool-call evidence of a delegation: capturing each native tool result of a running
 * job (`<id>.tools/*.json`, bounded), verifying the manifest bound into the terminal artifact,
 * bounded owner/reviewer reads of one capture, and whether a review's artifact reads cover a target.
 */
import { promises as fs } from "fs";
import path from "path";
import { STALE_FILE_WRITE_PREFIX } from "../tools/file-tracker.js";
import type { ReviewToolEvidence, ToolResult } from "../types/index.js";
import { withFileLock } from "../utils/file-lock.js";
import { isLinkFreeBelow } from "../utils/link-free-path.js";
import { logger } from "../utils/logger.js";
import { resultVersion, toolArtifactsDigest, verifyResultVersion } from "./delegation-result-render.js";
import { loadDelegation, type StoredDelegation, writeRecord } from "./delegation-store.js";
import { readRevalidationSource } from "./plan-revalidation.js";
import { attemptedWritePaths, isMutationTool } from "./worker-failure-recovery.js";

export const WRITTEN_PATHS_PER_JOB = 200;

function toolArtifactDir(jobPath: string): string {
  return jobPath.replace(/\.json$/, ".tools");
}

/** Saved inputs of a failed job's captured edit/write calls (for attemptedWritePaths). */
export async function readMutationCaptures(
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

export async function readStoredToolArtifact(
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

export async function artifactEvidenceCoversTarget(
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
