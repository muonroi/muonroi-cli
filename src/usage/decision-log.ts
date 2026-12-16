/**
 * src/usage/decision-log.ts
 *
 * Per-turn orchestrator decision log. Captures the binary YES/NO decisions
 * that gate expensive paths (auto-council, post-turn compaction, mode switch)
 * along with the reason so reports can answer "why did we burn $0.30 on a
 * council just now?" or "we paid for compaction every 4 turns — is the
 * threshold tuned wrong?".
 *
 * Companion to:
 *   - cost-log.ts (every LLM call: model, tokens, cost)
 *   - pil/budget-log.ts (every pipeline run: per-layer prompt growth)
 *
 * Best-effort append; failures never break the orchestrator.
 *
 * Existing daily decision files are read-only history.
 */

import { appendReportEvent } from "../utils/logger.js";
import { reportDays, reportRows } from "./report-history.js";

export type DecisionKind =
  | "auth-fallback"
  | "auto-council"
  | "post-turn-compact"
  | "router-tier"
  | "permission-override"
  | "permission-mode"
  | "yolo-override"
  | "scope-gate";

export interface DecisionLogEntry {
  ts: number;
  sessionId?: string | null;
  kind: DecisionKind;
  /** true if the expensive path was taken; false if skipped. */
  taken: boolean;
  /** Short human-readable explanation suitable for a report column. */
  reason: string;
  /** Optional free-form data — taskType, confidence, model chosen, etc. */
  meta?: Record<string, unknown>;
}

export async function appendDecisionLog(entry: DecisionLogEntry, homeOverride?: string): Promise<void> {
  // Permission audits require the redacted command for the security report.
  appendReportEvent("usage", "decision", entry, homeOverride);
}

export async function readDecisionLog(date?: string, homeOverride?: string): Promise<DecisionLogEntry[]> {
  return reportRows<DecisionLogEntry>("decision", date, homeOverride);
}

export async function listDecisionLogDates(homeOverride?: string): Promise<string[]> {
  return reportDays("decision", homeOverride);
}
