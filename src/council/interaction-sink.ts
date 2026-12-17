/**
 * src/council/interaction-sink.ts
 *
 * F7: one entry point for council interaction rows. `interaction_logs` FK-references
 * `sessions(id)`, so a detached/sessionless council (no real session row) used to
 * insert under a fabricated "unknown" id and fail with `FOREIGN KEY constraint
 * failed` — losing the row (and, via the fail-open path, hiding later errors).
 *
 * Session-scoped councils keep the SQLite row exactly as before. Sessionless ones
 * write the same row to the JSONL application log (namespace `usage`, message
 * {@link COUNCIL_INTERACTION_MESSAGE}) — the sink detached workers already use for
 * cost — tagged with the delegation scope (parentSessionId / delegationId) so the
 * rows stay findable.
 */

import { logInteraction } from "../storage/index.js";
import { getLogContext } from "../utils/log-context.js";
import { appendReportEvent } from "../utils/logger.js";

export const COUNCIL_INTERACTION_MESSAGE = "council_interaction";

type InteractionMeta = NonNullable<Parameters<typeof logInteraction>[2]>;
type InteractionType = Parameters<typeof logInteraction>[1];

export function logCouncilInteraction(
  sessionId: string | undefined,
  eventType: InteractionType,
  metadata?: InteractionMeta,
  opts?: { home?: string; runId?: string },
): void {
  if (sessionId) {
    logInteraction(sessionId, eventType, metadata);
    return;
  }
  const scope = getLogContext();
  const written = appendReportEvent(
    "usage",
    COUNCIL_INTERACTION_MESSAGE,
    {
      eventType,
      ...metadata,
      runId: opts?.runId,
      parentSessionId: scope.parentSessionId,
      delegationId: scope.delegationId,
    },
    opts?.home,
    eventType === "error" ? "error" : "info",
  );
  if (!written) {
    console.error(`[council/interaction-sink] sessionless interaction row could not be written`, {
      eventType,
      eventSubtype: metadata?.eventSubtype,
    });
  }
}

/**
 * Product-loop / sprint rows: `sessionId` is the real chat session when there is one,
 * `runId` the product-run id (which has NO sessions row, so it is never a valid
 * interaction_logs FK). With a session the row is unchanged; without one it goes to the
 * sessionless sink tagged with `runId`.
 */
export function logRunInteraction(
  scope: { sessionId?: string; runId?: string },
  eventType: InteractionType,
  metadata?: InteractionMeta,
  opts?: { home?: string },
): void {
  logCouncilInteraction(scope.sessionId, eventType, metadata, { ...opts, runId: scope.runId });
}
