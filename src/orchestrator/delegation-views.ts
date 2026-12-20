/**
 * What main is shown of a saved delegation result: the model view (host proof blocks
 * summarized), inline delivery and paging, the completion notice, the running refusal, the
 * worker-answer excerpt, and the `DelegationRun` summary. Pure functions of a record + its text.
 */
import { createHash } from "crypto";
import type { DelegationRun, ToolResult } from "../types/index";
import {
  councilCostNotice,
  councilDegradedNotice,
  createSummary,
  hostVerificationFailure,
  resultReference,
} from "./delegation-result-render.js";
import type { StoredDelegation } from "./delegation-store.js";
import { isMutationTool, isWorkerCommandTool } from "./worker-failure-recovery.js";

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
export function inlinesResult(record: StoredDelegation): boolean {
  return record.status === "complete" && !record.planReview && !record.planRevalidation;
}

/**
 * One page of a saved result plus how to continue. `delegation_read` without a
 * toolCallId used to ignore offset/maxChars and always return everything.
 */
/** Answer to any read of a job that has not finished: no content, no polling. */
export function runningRefusal(id: string): ToolResult {
  return {
    success: true,
    output: `delegation_running: jobId=${id} is still running — you will be woken with its result on completion. No content is available yet; do not poll. If nothing else is pending, end the turn.`,
  };
}

/** True when a page starting at `offset` returns the result through its last char. */
export function pageReachesEnd(output: string, offset = 0, maxChars?: number): boolean {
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

export const VERIFY_EVIDENCE_JOBS = 12;
export const VERIFY_EVIDENCE_EXCERPT = 1200;

/** The worker's own answer: after the header separator, before the host proof block. */
export function workerAnswer(output: string): string {
  const sep = output.indexOf("\n---\n");
  const body = sep >= 0 ? output.slice(sep + 5) : output;
  const proof = body.lastIndexOf("\n## Host review evidence\n");
  return (proof >= 0 ? body.slice(0, proof) : body).trim();
}

/** Head and tail of a long text: workers state their conclusion first or last. */
export function excerpt(text: string, max: number): string {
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

export function formatNotification(
  record: StoredDelegation,
  output?: string,
  inlineChars = inlineResultChars(),
): string {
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

export function toDelegationRun(record: StoredDelegation): DelegationRun {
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
