/**
 * src/council/degraded.ts
 *
 * F3 — record and render leader control steps that fell back to a default.
 *
 * Council probes 1 and 2 (2026-12-16): leader panel_select, evaluate and
 * plan_debate all failed, the debate ran on a default roster and generic
 * stances, and the record still said `confidence: high`. Each fallback branch
 * keeps its behaviour and now also reports a step here, so the record, the
 * confidence level and the rendered summary say the run was degraded.
 */

import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import type { CouncilDegradedSink, CouncilDegradedStep } from "./types.js";

/** Hand one fallback to the run's sink. `reason` = `describeError(err).message`. */
export function reportDegraded(sink: CouncilDegradedSink | undefined, phase: string, err: unknown): void {
  if (!sink) return;
  const reason = describeError(err).message;
  try {
    sink({ phase, reason });
  } catch (sinkErr) {
    // The sink is a host array push; a throw here must not turn a fallback
    // into a council failure, but it must not vanish either.
    logger.error("orchestrator", "[council/degraded] degradation sink threw", {
      phase,
      reason,
      error: describeError(sinkErr).message,
    });
  }
}

/** Distinct phases in first-seen order. */
export function degradedPhases(steps: readonly CouncilDegradedStep[] | undefined): string[] {
  return [...new Set((steps ?? []).map((s) => s.phase))];
}

/** The visible marker, e.g. `DEGRADED: panel_select, plan_debate`. Empty when healthy. */
export function formatDegradedLine(steps: readonly CouncilDegradedStep[] | undefined): string {
  const phases = degradedPhases(steps);
  return phases.length > 0 ? `DEGRADED: ${phases.join(", ")}` : "";
}

/** A degraded run's confidence is at most "low"; a healthy run keeps its level. */
export function capConfidenceForDegraded<L extends "high" | "medium" | "low">(
  level: L,
  steps: readonly CouncilDegradedStep[] | undefined,
): L | "low" {
  return steps && steps.length > 0 ? "low" : level;
}
