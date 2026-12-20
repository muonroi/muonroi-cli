/**
 * Native Flow plan review: dispatching the bound plan-review council (deduplicated per owner,
 * plan inputs and depth; a revalidation request goes to the revalidation dispatch) and reading a
 * completed review back for adjudication, with every binding re-checked at the final write.
 */
import { readFileSync } from "node:fs";
import { promises as fs } from "fs";
import path from "path";
import type { ToolResult } from "../types/index";
import { BACKGROUND_WAIT_GUIDANCE } from "../utils/background-jobs.js";
import { withFileLock } from "../utils/file-lock.js";
import {
  assertPlanReviewCurrent,
  type CompletedPlanReview,
  type PlanReviewDispatch,
  type PlanReviewRead,
  planReviewBinding,
} from "../workflow/async-plan-review.js";
import { buildCouncilContextBundle } from "../workflow/council-context.js";
import { buildDebateTopic } from "../workflow/plan-council-prompts.js";
import { inspectStructuredVerdict, VERDICT_OUTPUT_CONTRACT } from "../workflow/verdict-schema.js";
import { readCouncilReport } from "./council-report.js";
import type { DelegationHost } from "./delegation-host.js";
import { verifyResultVersion } from "./delegation-result-render.js";
import { ensureDelegationsDir, type StartDelegationOptions, type StoredDelegation } from "./delegation-store.js";
import { toDelegationRun } from "./delegation-views.js";
import { assertPlanRevalidationEvidence, readRevalidationSource } from "./plan-revalidation.js";
import { captureSourceSnapshot, describeSourceChanges } from "./review-evidence.js";

export async function startPlanReview(
  host: DelegationHost,
  request: PlanReviewDispatch,
  options: StartDelegationOptions,
  signal?: AbortSignal,
): Promise<ToolResult> {
  signal?.throwIfAborted();
  if (!host.getOwnerId()) return { success: false, output: "Plan review requires an owning main session." };
  const cwd = host.getCwd();
  if (request.expectedCwd && path.relative(cwd, request.expectedCwd) !== "")
    return { success: false, output: "Plan review workspace changed before dispatch." };
  const dir = await ensureDelegationsDir(host.getStorageCwd());
  // Serialize dispatch only, never the debate. Duplicate calls reuse the one
  // owned current review rather than spending another paid council.
  return withFileLock(path.join(dir, "plan-review-dispatch"), async () => {
    signal?.throwIfAborted();
    if (request.revalidation) return host.startPlanRevalidation(cwd, request, options, signal);
    const binding = planReviewBinding(cwd, request);
    for (const jobPath of await host.jobPaths()) {
      const job = await host.reconcile(jobPath);
      if (
        job &&
        job.parentSessionId === host.getOwnerId() &&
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
    return host.spawnWorker(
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

export async function readPlanReview(host: DelegationHost, input: PlanReviewRead): Promise<CompletedPlanReview> {
  const record = await host.getById(input.jobId);
  // Collect every failing condition so the refusal names them all at once.
  const problems: string[] = [];
  if (!host.getOwnerId()) problems.push("no owning session");
  if (input.expectedCwd && path.relative(host.getCwd(), input.expectedCwd) !== "")
    problems.push("workspace changed before reading the review");
  if (!record) problems.push(`job ${input.jobId} not found`);
  else {
    if (record.parentSessionId !== host.getOwnerId()) problems.push("job is not owned by this session");
    if ((record.kind !== "council" && !record.planRevalidation) || !record.planReview)
      problems.push("job is not a native plan review");
    if (path.resolve(record.cwd) !== path.resolve(host.getCwd())) problems.push("job belongs to another workspace");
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
        await host.jobPath(record.planRevalidation.sourceJobId),
        host.getOwnerId(),
        host.getCwd(),
        { jobId: record.planRevalidation.sourceJobId, resultVersion: record.planRevalidation.sourceResultVersion },
      )
    : undefined;
  if (record.planRevalidation) assertPlanRevalidationEvidence(host.jobPathForRecord(record), record, output);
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
        await host.jobPath(record.planRevalidation.sourceJobId),
        host.getOwnerId(),
        host.getCwd(),
        { jobId: record.planRevalidation.sourceJobId, resultVersion: record.planRevalidation.sourceResultVersion },
      );
      assertPlanRevalidationEvidence(host.jobPathForRecord(record), record, readFileSync(record.outputPath, "utf8"));
    }
    if (record.parentSessionId !== host.getOwnerId() || path.resolve(record.cwd) !== path.resolve(host.getCwd())) {
      throw new Error("plan_review_refused: Owner or workspace changed before completion.");
    }
    verifyResultVersion(record, readFileSync(record.outputPath, "utf8"));
    if (record.councilReport) {
      if (record.planReviewDossierReadVersion !== input.resultVersion)
        throw new Error("plan_review_refused: Read report:findings.json before adjudicating this dossier.");
      // Check every bound dossier file at the final write boundary, including
      // actual captures, not just a model's synthesis or a manifest claim.
      for (const name of record.councilReport.files) readCouncilReport(host.jobPathForRecord(record), record, name);
    }
    assertPlanReviewCurrent(host.getCwd(), record.planReview!);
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

export function jobPathForRecord(record: StoredDelegation): string {
  return path.join(path.dirname(record.outputPath), `${record.id}.json`);
}
