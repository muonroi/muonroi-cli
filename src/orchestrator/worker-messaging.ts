/** Deliver instructions to owned workers and surface their replies in the parent turn. */
import type { ToolResult } from "../types/index.js";
import { isTuiActive } from "../utils/logger.js";
import type { DelegationManager } from "./delegations.js";
import type { ExecutionRole } from "./orchestration-policy.js";
import { surfaceWorkerGrounding } from "./worker-grounding.js";

interface Sender {
  readonly executionRole: ExecutionRole;
  readonly _helperParentSessionId: string | null;
  readonly session: { id: string } | null;
  readonly delegations: Pick<DelegationManager, "sendMessage">;
  waitForDelegation(id: string, signal?: AbortSignal): Promise<ToolResult>;
}

export async function waitForWorker(
  delegations: Pick<DelegationManager, "waitResult">,
  consume: () => Promise<string[]>,
  id: string,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const result = await delegations.waitResult(id, signal);
  if (result.success && result.output?.includes("status=running")) await consume();
  surfaceWorkerGrounding(result.output, id);
  return result;
}

export async function sendWorkerMessage(
  host: Sender,
  id: string,
  message: string,
  replyTo: string | undefined,
  toolCallId: string,
  signal?: AbortSignal,
  writeScope?: string[],
): Promise<ToolResult> {
  if (
    host.executionRole !== "orchestrator" ||
    (host._helperParentSessionId && host.session?.id !== host._helperParentSessionId)
  )
    return { success: false, output: "Only the owning main may send worker instructions/replies." };
  const sent = await host.delegations.sendMessage(
    id,
    message,
    replyTo,
    toolCallId,
    ...(writeScope !== undefined ? [writeScope] : []),
  );
  if (!sent.success || !replyTo?.trim() || isTuiActive()) return sent;
  const next = await host.waitForDelegation(id, signal);
  return { ...next, output: `${sent.output}\n\n${next.output}` };
}
