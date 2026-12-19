// Small helpers shared by executeToolEngine's phase modules (tool-engine*.ts):
// the `.catch` loggers for hooks / post-turn compaction / telemetry writes, the
// response-tool spam cap, and the pending plan-review receipt check. Moved
// verbatim from tool-engine.ts (phase-2 split, docs/superpowers/plans/
// 2026-12-19-tool-engine-phase2.md). Must not import tool-engine.ts or
// message-processor.ts.
import { safeParseJSON } from "@ai-sdk/provider-utils";
import type { ModelMessage } from "ai";
import { logger } from "../utils/logger.js";

/** `.catch` handler for a hook whose failure must not fail the turn — logged, never swallowed. */
export function hookFailed(event: string, sessionId: string | undefined): (err: unknown) => void {
  return (err) => {
    logger.warn("orchestrator", `${event} hook failed`, {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  };
}

/** `.catch` handler for the fire-and-forget post-turn compaction. */
export function postTurnCompactFailed(sessionId: string | undefined): (err: unknown) => void {
  return (err) => {
    logger.warn("orchestrator", "postTurnCompact failed", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  };
}

/**
 * Telemetry writes (logInteraction / harness events) are best-effort and must
 * never break a turn, but a failing write must not vanish either: log it at
 * debug with the event name so a missing telemetry row is diagnosable.
 */
export function logTelemetryFailure(event: string, err: unknown): void {
  logger.debug("orchestrator", `[tool-engine] telemetry write failed: ${event}`, {
    error: err instanceof Error ? err.message : String(err),
  });
}

/**
 * Max response-tool (`respond_*`) calls tolerated within a single turn before
 * the orchestrator finalizes early with the best answer buffered so far. A
 * well-behaved turn emits the response tool ONCE; a hedge-then-answer emits 2.
 * Beyond that is degenerate spam (session 8d8f498268ed: 80× identical
 * respond_general in one generation). Set to 3 so the legitimate ≤2 patterns
 * are never cut short.
 */
export const RESPONSE_TOOL_SPAM_CAP = 3;

export async function hasPendingPlanReview(message: ModelMessage | undefined): Promise<boolean> {
  if (message?.role !== "tool") return false;
  for (const part of message.content) {
    if (part.type !== "tool-result" || part.toolName !== "flow_plan_review") continue;
    const output = part.output;
    const parsed = output.type === "text" ? await safeParseJSON({ text: output.value }) : undefined;
    const receipt = parsed?.success ? parsed.value : output.type === "json" ? output.value : undefined;
    if (
      receipt &&
      typeof receipt === "object" &&
      !Array.isArray(receipt) &&
      receipt.ok === true &&
      receipt.pending === true &&
      receipt.nextAction === "await_background_result"
    )
      return true;
  }
  return false;
}
