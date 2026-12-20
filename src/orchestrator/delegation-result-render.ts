/**
 * Delegation result rendering: the terminal `.md` artifact a finished job saves (renderOutput),
 * its version proof (resultVersion = sha256 of the rendered bytes, verifyResultVersion, the
 * tool-artifact manifest digest) and the shared header lines derived from a record (title,
 * summary, host-verification refusal, council degraded/cost notices, result reference).
 */
import { createHash } from "crypto";
import path from "path";
import { formatCouncilCostLine } from "../council/cost.js";
import { degradingSteps, formatDegradedLine } from "../council/degraded.js";
import { councilReportDirectory } from "./council-report.js";
import type { StoredDelegation } from "./delegation-store.js";
import { failureRecoveryGuidance } from "./worker-failure-recovery.js";

export function toolArtifactsDigest(record: StoredDelegation): string {
  return resultVersion(JSON.stringify({ artifacts: record.toolArtifacts ?? [], error: record.artifactError ?? null }));
}

export function createTitle(text: string, fallback: string): string {
  const firstLine = text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  const source = firstLine || fallback.trim() || "Background delegation";
  return source.length <= 48 ? source : `${source.slice(0, 45).trimEnd()}...`;
}

export function createSummary(text: string): string {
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

export function hostVerificationFailure(record: StoredDelegation): string | undefined {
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

export function renderOutput(record: StoredDelegation, content: string): string {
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
 * F3 — a council job whose leader control steps fell back says so wherever main
 * reads it. Its verdict is never plan admission (flow_plan_review refuses it).
 */
export function councilDegradedNotice(record: StoredDelegation): string[] {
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
export function councilCostNotice(record: StoredDelegation): string[] {
  const line = formatCouncilCostLine(record.councilTrace?.cost, record.councilTrace?.budgetStop);
  return line ? [line] : [];
}

export function resultVersion(output: string): string {
  return createHash("sha256").update(output).digest("hex");
}

export function verifyResultVersion(record: StoredDelegation, output: string): string {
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

export function resultReference(record: StoredDelegation): string {
  return `jobId=${record.id}\nresultVersion=${record.resultVersion}\nSaved result: ${record.outputPath}`;
}
