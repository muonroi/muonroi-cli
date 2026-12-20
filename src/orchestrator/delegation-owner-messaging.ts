/**
 * Owner -> worker messaging: main's bound endpoint that queues an instruction or a reply on a
 * live worker's mailbox (idempotent per tool call), optionally widening the worker's file scope
 * effective before its next write.
 */
import { WorkerWriteScope } from "../tools/worker-write-scope.js";
import type { ToolResult } from "../types/index";
import { withFileLock } from "../utils/file-lock.js";
import { logger } from "../utils/logger.js";
import type { DelegationHost } from "./delegation-host.js";
import { appendMessage, MESSAGE_LIMITS } from "./delegation-mailbox.js";
import { loadDelegation, writeRecord } from "./delegation-store.js";

export async function sendMessage(
  host: DelegationHost,
  id: string,
  message: string,
  replyTo: string | undefined,
  toolCallId: string,
  writeScope?: string[],
): Promise<ToolResult> {
  try {
    // Providers may emit an empty optional string for a proactive instruction.
    // Nonempty opaque correlation IDs remain unchanged and must still match.
    if (typeof replyTo === "string" && !replyTo.trim()) replyTo = undefined;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id) || !host.getOwnerId())
      throw new Error("message requires a valid owned job ID and main session.");
    const record = await host.getById(id);
    if (!record || record.parentSessionId !== host.getOwnerId())
      throw new Error("message job is not owned by this main session.");
    const jobPath = await host.jobPath(id);
    return await withFileLock(jobPath, async () => {
      const current = await loadDelegation(jobPath);
      if (current.parentSessionId !== host.getOwnerId()) throw new Error("message job ownership changed.");
      if (current.messagingProtocol !== 1)
        throw new Error("message receiver unsupported: legacy worker has no messaging protocol; start a new worker.");
      const previous = current.mailbox?.messages.find((m) => m.sender === "main" && m.toolCallId === toolCallId);
      if (previous && JSON.stringify(previous.writeScope) !== JSON.stringify(writeScope))
        throw new Error("message scope idempotency conflict.");
      let updatedScope: WorkerWriteScope | undefined;
      if (writeScope !== undefined && !previous) {
        if (
          current.writeScope === undefined ||
          !current.writeScopeBinding ||
          !Number.isSafeInteger(current.writeScopeVersion)
        )
          throw new Error("Cannot retrofit file isolation onto an unscoped live worker; start a file-scoped worker.");
        updatedScope = new WorkerWriteScope(current.cwd, writeScope);
        if (updatedScope.binding.root !== current.writeScopeBinding.root)
          throw new Error("Scope decisions cannot change the execution workspace.");
      }
      const sent = appendMessage(
        current,
        "main",
        replyTo === undefined ? "instruction" : "reply",
        message,
        toolCallId,
        replyTo,
      );
      if (updatedScope) {
        const scopeBytes = Buffer.byteLength(JSON.stringify(writeScope), "utf8");
        if (current.mailbox!.totalBytes + scopeBytes > MESSAGE_LIMITS.totalBytes)
          throw new Error("message mailbox capacity exceeded by scope decision.");
        current.mailbox!.totalBytes += scopeBytes;
        current.writeScope = [...writeScope!];
        current.writeScopeVersion! += 1;
        current.writeScopeBinding = updatedScope.binding;
        sent.writeScope = [...writeScope!];
        sent.writeScopeVersion = current.writeScopeVersion;
      }
      await writeRecord(jobPath, current);
      return {
        success: true,
        output: `jobId=${id} status=${current.status} messageId=${sent.id} sequence=${sent.sequence} kind=${sent.kind} queued=true${replyTo ? ` replyTo=${replyTo}` : ""}${sent.writeScopeVersion ? ` writeScopeVersion=${sent.writeScopeVersion} writeScope=${JSON.stringify(sent.writeScope)} effective=before-next-write` : ""}`,
      };
    });
  } catch (err) {
    logger.file("warn", "orchestrator", "Owner message refused", { id, error: String(err) });
    return { success: false, output: `message_refused: ${err instanceof Error ? err.message : String(err)}` };
  }
}
