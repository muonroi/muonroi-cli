/**
 * F6 fix round 1 — the interactive /council planner path. runPlannerPhase writes
 * PLAN.md on `plannerModelId`; runPlanReview must not seat the critic reviewer on
 * that model. Exercised on the real runPlanReview (plan-phase is not mocked).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../storage/index.js", () => ({ logInteraction: vi.fn() }));

import { planningArtifact } from "../../workflow/paths.js";
import type { CriticAuthorResult } from "../critic-author.js";
import { runPlanReview } from "../plan-phase.js";
import type { CouncilLLM, CouncilParticipant } from "../types.js";

const APPROVE = '```council-verdict\n{"verdict":"approve","concerns":[]}\n```';
const dirs: string[] = [];

function workspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), "plan-phase-critic-"));
  dirs.push(cwd);
  mkdirSync(join(cwd, ".planning"), { recursive: true });
  writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Plan\n\n## P1 - Edit\n- acceptance: tests pass\n", "utf8");
  return cwd;
}

const panel = (otherModel: string) =>
  [
    {
      role: "implement",
      model: "m-author",
      position: "p1",
      stance: { name: "Critical Reviewer", lens: "Stress-test." },
    },
    { role: "verify", model: otherModel, position: "p2", stance: { name: "Primary Analyst", lens: "Analyse." } },
  ] as CouncilParticipant[];

async function review(otherModel: string, pool?: Array<{ model: string; provider: string; description: string }>) {
  const calls: Array<{ model: string; prompt: string }> = [];
  const llm = {
    generate: vi.fn(async (model: string, _system: string, prompt: string) => {
      calls.push({ model, prompt });
      return APPROVE;
    }),
  } as unknown as CouncilLLM;
  let result: CriticAuthorResult | undefined;
  const gen = runPlanReview({
    cwd: workspace(),
    topic: "t",
    synthesis: "s",
    exchanges: "",
    plannerModelId: "m-author",
    leaderModelId: "m-leader",
    participants: panel(otherModel),
    llm,
    criticSeparation: pool && {
      pool,
      pinned: new Set(),
      isBlocked: () => false,
      onResult: (r) => {
        result = r;
      },
    },
  });
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return { criticModel: calls.find((c) => c.prompt.includes("Critical Reviewer"))?.model, result, calls };
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("F6 — plan review keeps the critic reviewer off the planner's model", () => {
  const pool = [
    { model: "m-author", provider: "pa", description: "" },
    { model: "m-other", provider: "pb", description: "" },
    { model: "m-third", provider: "pc", description: "" },
  ];

  it("without separation the critic reviews on the author's model (the morning-run shape)", async () => {
    expect((await review("m-other")).criticModel).toBe("m-author");
  });

  it("with separation the critic reviews on another panel model", async () => {
    const { criticModel, result, calls } = await review("m-other", pool);
    expect(criticModel).toBe("m-other");
    expect(result?.criticIsAuthor).toBeUndefined();
    expect(calls.map((c) => c.model).sort()).toEqual(["m-author", "m-other"]);
  });

  it("whole panel on the author's model → critic reviews on an unused pool model", async () => {
    const { criticModel, result } = await review("m-author", pool);
    expect(criticModel).toBe("m-other");
    expect(result?.changes).toEqual([expect.objectContaining({ action: "replaced", to: "m-other" })]);
  });

  it("no alternative anywhere → critic stays and criticIsAuthor is reported", async () => {
    const { criticModel, result } = await review("m-author", [{ model: "m-author", provider: "pa", description: "" }]);
    expect(criticModel).toBe("m-author");
    expect(result?.criticIsAuthor).toBe(true);
  });
});
