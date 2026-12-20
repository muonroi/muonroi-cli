/**
 * Read-only owner queries over this session's delegations: a job's title, the run list, the
 * finished workers' evidence for the FLOW verify council, the paths their captured writes
 * targeted, and the post-compaction ledger snapshot. Never marks delivery, ACK or notification.
 */
import { promises as fs } from "fs";
import type { DelegationRun } from "../types/index";
import { logger } from "../utils/logger.js";
import { readMutationCaptures, WRITTEN_PATHS_PER_JOB } from "./delegation-artifacts.js";
import type { DelegationHost } from "./delegation-host.js";
import { pendingQuestion } from "./delegation-mailbox.js";
import type { DelegationLedgerEntry, StoredDelegation } from "./delegation-store.js";
import {
  excerpt,
  toDelegationRun,
  VERIFY_EVIDENCE_EXCERPT,
  VERIFY_EVIDENCE_JOBS,
  workerAnswer,
} from "./delegation-views.js";
import { attemptedWritePaths } from "./worker-failure-recovery.js";

export async function ownedJobTitle(host: DelegationHost, id: string): Promise<string | undefined> {
  const owner = host.getOwnerId();
  if (!owner) return undefined;
  const record = await host.getById(id);
  return record?.parentSessionId === owner ? record.description?.trim() || record.title?.trim() : undefined;
}

export async function list(host: DelegationHost): Promise<DelegationRun[]> {
  const items = await Promise.all((await host.jobPaths()).map((jobPath) => host.reconcile(jobPath)));

  return items
    .filter((item): item is StoredDelegation => item !== null)
    .filter((item) => host.canAccess(item))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .map(toDelegationRun);
}

/**
 * Host-recorded evidence of this session's finished workers, for the FLOW verify
 * council, so a proof a worker already produced reaches the council even when
 * main's own flow_verify evidence leaves it out. Measured (session 36185ebf61a8):
 * the council raised F4 "byte-compare BOTH protected homes" in verify rounds 1,
 * 3 and 4 although worker steady-teal-otter had run exactly that proof at 04:40;
 * main's evidence (2.4-3.9k chars, capped at 4k) did not mention it in rounds 3
 * and 4. Read-only: never marks delivery, ACK or notification.
 */
export async function verifyWorkerEvidence(host: DelegationHost, limit = VERIFY_EVIDENCE_JOBS): Promise<string> {
  const items = await Promise.all((await host.jobPaths()).map((jobPath) => host.reconcile(jobPath)));
  const done = items
    .filter((item): item is StoredDelegation => item !== null)
    .filter((item) => host.canAccess(item))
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
export async function writtenPaths(host: DelegationHost, sinceIso?: string | null): Promise<string[]> {
  const perJob: Array<{ startedAt: string; paths: string[] }> = [];
  for (const jobPath of await host.jobPaths()) {
    const record = await host.reconcile(jobPath);
    if (!record || !host.canAccess(record) || record.kind === "council" || record.planReview) continue;
    if (sinceIso && record.startedAt < sinceIso) continue;
    const paths = attemptedWritePaths(await readMutationCaptures(jobPath, record), WRITTEN_PATHS_PER_JOB) ?? [];
    perJob.push({ startedAt: record.startedAt, paths });
  }
  return perJob.sort((a, b) => a.startedAt.localeCompare(b.startedAt)).flatMap((job) => job.paths);
}

/**
 * Read-only snapshot for the host-carried post-compaction delegation ledger
 * (delegation-ledger.ts). Same visibility and reconcile semantics as `list()`;
 * never marks delivery, ACK or notification.
 */
export async function ledgerSnapshot(host: DelegationHost): Promise<DelegationLedgerEntry[]> {
  const items = await Promise.all((await host.jobPaths()).map((jobPath) => host.reconcile(jobPath)));
  return items
    .filter((item): item is StoredDelegation => item !== null)
    .filter((item) => host.canAccess(item))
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
