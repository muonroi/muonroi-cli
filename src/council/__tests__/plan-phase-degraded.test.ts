/**
 * F3 I4 — interactive `/council` → implement: a plan drafted from a DEGRADED
 * council is never admitted by the panel plan review (plan-phase.ts). Before the
 * fix runPlanReview wrote `verdict: pass` and opened canExecute even though the
 * run had just printed "this verdict does not count as plan admission".
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../storage/index.js", () => ({ logInteraction: vi.fn() }));

import { planningArtifact } from "../../workflow/paths.js";
import { canExecute, readPlanVerifyVerdict, readState } from "../../workflow/workflow-engine.js";
import { runPlanReview } from "../plan-phase.js";
import type { CouncilDegradedStep, CouncilLLM, CouncilParticipant } from "../types.js";

const APPROVE = '```council-verdict\n{"verdict":"approve","concerns":[]}\n```';
const dirs: string[] = [];

function workspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), "plan-phase-degraded-"));
  dirs.push(cwd);
  mkdirSync(join(cwd, ".planning"), { recursive: true });
  writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Plan\n\n## P1 — Edit\n- acceptance: tests pass\n", "utf8");
  return cwd;
}

async function review(cwd: string, degraded?: CouncilDegradedStep[]) {
  const llm = { generate: vi.fn(async () => APPROVE) } as unknown as CouncilLLM;
  const participants = [
    { role: "implement", model: "m-a", position: "approve" },
    { role: "verify", model: "m-b", position: "approve" },
  ] as CouncilParticipant[];
  const gen = runPlanReview({
    cwd,
    topic: "t",
    synthesis: "s",
    exchanges: "",
    plannerModelId: "leader",
    leaderModelId: "leader",
    participants,
    llm,
    degraded,
  });
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return { outcome: step.value, llm };
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("F3 I4 — runPlanReview refuses admission for a degraded council", () => {
  it("degraded → verdict: degraded on disk, not verified, gate closed, reviewers not called", async () => {
    const cwd = workspace();
    const { outcome, llm } = await review(cwd, [{ phase: "panel_select", reason: "quota", severity: "degraded" }]);
    expect(outcome.planVerified).toBe(false);
    expect(outcome.degraded).toEqual({ phases: ["panel_select"] });
    expect(outcome.concerns[0]).toContain("DEGRADED: panel_select");
    expect(llm.generate).not.toHaveBeenCalled();
    const verify = readFileSync(planningArtifact(cwd, "PLAN-VERIFY.md"), "utf8");
    expect(verify).toContain("verdict: degraded");
    expect(verify).toContain("rerunRequired: yes");
    expect(readPlanVerifyVerdict(cwd)).toBeNull();
    expect(canExecute(cwd, "heavy").allowed).toBe(false);
    expect(readState(cwd).planVerified).toBe(false);
  });

  it("recovered-only or healthy → the panel review runs and an approve admits (unchanged)", async () => {
    for (const degraded of [undefined, [{ phase: "research_need", reason: "x", severity: "recovered" as const }]]) {
      const cwd = workspace();
      const { outcome, llm } = await review(cwd, degraded);
      expect(llm.generate).toHaveBeenCalled();
      expect(outcome.verdict).toBe("approve");
      expect(outcome.planVerified).toBe(true);
      expect(readPlanVerifyVerdict(cwd)).toBe("pass");
    }
  });
});
