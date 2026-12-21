/**
 * What the owning main session reads back from its delegations: a saved result (delivery
 * marking, handling block, model view, paging), a foreground host wait, one durable tool
 * capture or council dossier file, and the notifications of finished jobs and worker messages.
 */
import { createHash } from "crypto";
import { promises as fs } from "fs";
import type { ToolResult } from "../types/index";
import { withFileLock } from "../utils/file-lock.js";
import { logger } from "../utils/logger.js";
import { verdictFindings } from "../workflow/review-findings.js";
import { extractStructuredVerdict } from "../workflow/verdict-schema.js";
import { readCouncilReport } from "./council-report.js";
import { readStoredToolArtifact } from "./delegation-artifacts.js";
import type { FullDelivery } from "./delegation-delivery.js";
import type { DelegationHost } from "./delegation-host.js";
import { formatWorkerMessages, pendingQuestion } from "./delegation-mailbox.js";
import {
  councilCostNotice,
  councilDegradedNotice,
  resultReference,
  verifyResultVersion,
} from "./delegation-result-render.js";
import { type DelegationNotification, loadDelegation, readRecord, writeRecord } from "./delegation-store.js";
import {
  formatNotification,
  inlineResultChars,
  inlinesResult,
  pageReachesEnd,
  pageResultText,
  resultModelView,
  runningRefusal,
} from "./delegation-views.js";
import { beginBoundedWorkerWait, endBoundedWorkerWait } from "./interactive-pause.js";
import { failureRecoveryGuidance, workerFailureRecovery } from "./worker-failure-recovery.js";

/**
 * `via: "notice"` marks a delivery that reached main's context outside a tool
 * result (a helper receipt system message): it counts as processed after the
 * next model turn that starts with it, like an inline completion notice.
 */
export async function read(
  host: DelegationHost,
  id: string,
  deliverToOwner = true,
  via: FullDelivery["via"] = "read",
): Promise<string> {
  return (await host.readResult(id, deliverToOwner, undefined, via)).output ?? "";
}

/** Host I/O wait for headless foreground tools; never asks the model to poll. */
export async function waitResult(host: DelegationHost, id: string, signal?: AbortSignal): Promise<ToolResult> {
  beginBoundedWorkerWait();
  try {
    while (true) {
      if (signal?.aborted) {
        await host.kill(id);
        return { success: false, output: `Cancelled foreground wait for jobId=${id}.` };
      }
      const current = await host.getById(id);
      if (!current) return { success: false, output: `Owned jobId=${id} could not be loaded.` };
      if (current.status !== "running") {
        const result = await host.readResult(id);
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

export async function readResult(
  host: DelegationHost,
  id: string,
  deliverToOwner = true,
  page?: { offset?: number; maxChars?: number },
  deliveryVia: FullDelivery["via"] = "read",
): Promise<ToolResult> {
  const record = await host.getById(id);
  if (!record) {
    return {
      success: false,
      output: `Delegation "${id}" not found. Use \`delegation_list()\` to see available results.`,
    };
  }

  if (record.status === "running") return runningRefusal(id);

  try {
    const jobPath = await host.jobPath(id);
    return await withFileLock(jobPath, async () => {
      const current = await loadDelegation(jobPath);
      if (!host.canAccess(current)) return { success: false, output: `Delegation "${id}" belongs to another session.` };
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
      const accepted = current.acceptance ? await host.acceptanceIsCurrent(current) : false;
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
      if (deliverToOwner && !acknowledged) host.trackDelivered(current.id);
      if (deliverToOwner && !acknowledged && (!page || pageReachesEnd(view, page.offset, page.maxChars)))
        host.noteFullDelivery(current.id, current.resultVersion, deliveryVia);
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

export async function readToolArtifact(
  host: DelegationHost,
  id: string,
  toolCallId: string,
  version?: string,
  offset = 0,
  maxChars = 16000,
): Promise<ToolResult> {
  try {
    const record = await host.getById(id);
    if (!record || record.parentSessionId !== host.getOwnerId())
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
      const jobPath = await host.jobPath(id);
      return await withFileLock(jobPath, async () => {
        const current = await loadDelegation(jobPath);
        if (current.parentSessionId !== host.getOwnerId() || current.resultVersion !== version)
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
            host.noteFullDelivery(current.id, version, "read");
        }
        return {
          success: true,
          output: `jobId=${id}\nresultVersion=${version}\ndossierFile=${name}\noffset=${offset} totalChars=${body.length}\n${body.slice(offset, offset + maxChars)}`,
        };
      });
    }
    return await readStoredToolArtifact(record, await host.jobPath(id), toolCallId, version, offset, maxChars);
  } catch (err) {
    logger.file("warn", "orchestrator", "Durable tool artifact retrieval refused", {
      id,
      toolCallId,
      error: String(err),
    });
    return { success: false, output: `artifact_refused: ${String(err)}` };
  }
}

export async function consumeNotifications(
  host: DelegationHost,
  persistDelivery?: (notice: DelegationNotification) => void | Promise<void>,
): Promise<DelegationNotification[]> {
  const files = await host.jobPaths();
  const notifications: DelegationNotification[] = [];

  for (const jobPath of files) {
    try {
      const initial = await host.reconcile(jobPath);
      if (initial && initial.parentSessionId !== host.getOwnerId()) continue;
      await withFileLock(jobPath, async () => {
        const record = await readRecord(jobPath);
        if (record && record.parentSessionId === host.getOwnerId() && persistDelivery) {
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
        if (!record || record.parentSessionId !== host.getOwnerId() || record.status === "running" || record.notifiedAt)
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
        host.trackDelivered(record.id);
        // A failed/cancelled notice carries everything it will ever carry
        // (summary, error, recovery guidance; the body is only a pointer), so
        // it is a whole delivery too. Without this every failed job stayed
        // outstanding forever (4 of the 10 unacked jobs in c2fda568be6b).
        if (
          persistDelivery &&
          ((inlineChars > 0 && inlinesResult(record) && resultModelView(record, output).length <= inlineChars) ||
            record.status !== "complete")
        )
          host.noteFullDelivery(record.id, record.resultVersion, "notice");
        notifications.push(notification);
      });
    } catch (err) {
      logger.warn("orchestrator", "Delegation notification handoff remains pending", { jobPath, error: String(err) });
    }
  }

  return notifications.sort((a, b) => a.id.localeCompare(b.id));
}
