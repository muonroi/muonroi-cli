/**
 * F3 I1 — severity split: "degraded" caps confidence / refuses admission,
 * "recovered" is recorded and rendered as RECOVERED only. A step without
 * severity (pre-split records) reads as degraded.
 */
import { describe, expect, it, vi } from "vitest";
import { judgeReadiness } from "../clarifier.js";
import {
  capConfidenceForDegraded,
  degradedPhases,
  formatDegradedLine,
  formatRecoveredLine,
  hasDegradingStep,
} from "../degraded.js";
import type { CouncilDegradedStep, CouncilLLM } from "../types.js";

describe("degraded vs recovered", () => {
  const recovered: CouncilDegradedStep = { phase: "research_need", reason: "x", severity: "recovered" };
  const degraded: CouncilDegradedStep = { phase: "plan_debate", reason: "y", severity: "degraded" };
  const legacy: CouncilDegradedStep = { phase: "panel_select", reason: "z" };

  it("recovered-only keeps confidence and renders RECOVERED, not DEGRADED", () => {
    expect(capConfidenceForDegraded("high", [recovered])).toBe("high");
    expect(hasDegradingStep([recovered])).toBe(false);
    expect(formatDegradedLine([recovered])).toBe("");
    expect(formatRecoveredLine([recovered])).toBe("RECOVERED: research_need");
  });

  it("degraded and legacy (no severity) steps cap confidence and render DEGRADED", () => {
    expect(capConfidenceForDegraded("high", [recovered, degraded])).toBe("low");
    expect(capConfidenceForDegraded("medium", [legacy])).toBe("low");
    expect(degradedPhases([recovered, degraded, legacy])).toEqual(["plan_debate", "panel_select"]);
    expect(formatDegradedLine([legacy])).toBe("DEGRADED: panel_select");
  });

  it("readiness-judge failure is reported as recovered (conservative 'not ready' default)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const steps: CouncilDegradedStep[] = [];
    const llm = {
      generate: vi.fn(async () => {
        throw new Error("judge 503");
      }),
    } as unknown as CouncilLLM;
    const spec = { problemStatement: "t", constraints: [], successCriteria: [], scope: "", rawQA: [] };
    const verdict = await judgeReadiness(spec, "t", [], llm, "leader", false, (s) => steps.push(s));
    expect(verdict.ready).toBe(false);
    expect(steps).toEqual([
      { phase: "readiness_judge", reason: expect.stringContaining("judge 503"), severity: "recovered" },
    ]);
  });
});
