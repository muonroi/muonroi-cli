/**
 * Accepting a reviewed delegation result: binding the implementation and its independent review
 * (both delivered, current, same owner and workspace, host proof intact, a structured pass with
 * workspace or artifact evidence, unchanged source), and re-checking later — lock-free, inside
 * readResult's lock — that an acceptance is still current.
 */
import { promises as fs } from "fs";
import path from "path";
import type { DelegationAcceptanceInput, ToolResult } from "../types/index.js";
import { withFileLock } from "../utils/file-lock.js";
import { logger } from "../utils/logger.js";
import { artifactEvidenceCoversTarget } from "./delegation-artifacts.js";
import type { DelegationHost } from "./delegation-host.js";
import { hostVerificationFailure, verifyResultVersion } from "./delegation-result-render.js";
import { loadDelegation, readRecord, type StoredDelegation, writeRecord } from "./delegation-store.js";
import { captureSourceSnapshot, describeSourceChanges, sourceFingerprint } from "./review-evidence.js";

export async function accept(host: DelegationHost, input: DelegationAcceptanceInput): Promise<ToolResult> {
  try {
    if (!host.getOwnerId() || input.jobId === input.reviewJobId || process.env.MUONROI_BACKGROUND_CHILD === "1")
      throw new Error("Only main may accept a distinct independent review.");
    const paths = [await host.jobPath(input.jobId), await host.jobPath(input.reviewJobId)].sort();
    // All multi-record operations use this stable order; no reverse nested acquisition.
    return await withFileLock(paths[0]!, () =>
      withFileLock(paths[1]!, async () => {
        const target = await loadDelegation(await host.jobPath(input.jobId));
        const review = await loadDelegation(await host.jobPath(input.reviewJobId));
        for (const [record, version] of [
          [target, input.resultVersion],
          [review, input.reviewResultVersion],
        ] as const) {
          if (
            record.parentSessionId !== host.getOwnerId() ||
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
          await host.jobPath(target.id),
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
        await writeRecord(await host.jobPath(input.jobId), target);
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

export async function acceptanceIsCurrent(host: DelegationHost, record: StoredDelegation): Promise<boolean> {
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
    const review = await readRecord(await host.jobPath(receipt.reviewJobId));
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
        await host.jobPath(record.id),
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
