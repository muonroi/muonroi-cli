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

export type CouncilStepSeverity = NonNullable<CouncilDegradedStep["severity"]>;

/**
 * Hand one fallback to the run's sink. `reason` = `describeError(err).message`.
 * `severity` "recovered" = conservative default or another model stood in;
 * "degraded" (default) = a host default replaced a leader decision.
 */
export function reportDegraded(
  sink: CouncilDegradedSink | undefined,
  phase: string,
  err: unknown,
  severity: CouncilStepSeverity = "degraded",
): void {
  if (!sink) return;
  const reason = describeError(err).message;
  try {
    sink({ phase, reason, severity });
  } catch (sinkErr) {
    // The sink is a host array push; a throw here must not turn a fallback
    // into a council failure, but it must not vanish either.
    logger.error("orchestrator", "[council/degraded] degradation sink threw", {
      phase,
      reason,
      severity,
      error: describeError(sinkErr).message,
    });
  }
}

/** A missing severity reads as "degraded" (records written before severity existed). */
export function isDegradingStep(step: CouncilDegradedStep): boolean {
  return step.severity !== "recovered";
}

/** Steps that make the run degraded (cap confidence, refuse admission). */
export function degradingSteps(steps: readonly CouncilDegradedStep[] | undefined): CouncilDegradedStep[] {
  return (steps ?? []).filter(isDegradingStep);
}

export function hasDegradingStep(steps: readonly CouncilDegradedStep[] | undefined): boolean {
  return (steps ?? []).some(isDegradingStep);
}

/** Distinct DEGRADING phases in first-seen order. */
export function degradedPhases(steps: readonly CouncilDegradedStep[] | undefined): string[] {
  return [...new Set(degradingSteps(steps).map((s) => s.phase))];
}

/** Distinct RECOVERED phases in first-seen order. */
export function recoveredPhases(steps: readonly CouncilDegradedStep[] | undefined): string[] {
  return [...new Set((steps ?? []).filter((s) => !isDegradingStep(s)).map((s) => s.phase))];
}

/** The visible marker, e.g. `DEGRADED: panel_select, plan_debate`. Empty when no degrading step. */
export function formatDegradedLine(steps: readonly CouncilDegradedStep[] | undefined): string {
  const phases = degradedPhases(steps);
  return phases.length > 0 ? `DEGRADED: ${phases.join(", ")}` : "";
}

/** Informational marker, e.g. `RECOVERED: research_need`. Empty when nothing recovered. */
export function formatRecoveredLine(steps: readonly CouncilDegradedStep[] | undefined): string {
  const phases = recoveredPhases(steps);
  return phases.length > 0 ? `RECOVERED: ${phases.join(", ")}` : "";
}

/** A degraded run's confidence is at most "low"; recovered-only and healthy runs keep their level. */
export function capConfidenceForDegraded<L extends "high" | "medium" | "low">(
  level: L,
  steps: readonly CouncilDegradedStep[] | undefined,
): L | "low" {
  return hasDegradingStep(steps) ? "low" : level;
}
